import type { Adapter, Candidate, Capture, Condition, Issue, Page, RequestSpec, SourceScope, Stock } from '../../domain/adapter.js';
import { extractMpnFromTitle } from '../../domain/identity.js';

interface WatchlistItem {
  mpn: string;
  productId: string;
  url: string;
}

interface CitilinkPrice {
  current?: unknown;
  old?: unknown;
  club?: unknown;
  clubPriceViewType?: unknown;
  discount?: unknown;
}

interface CitilinkProductBase {
  id?: unknown;
  name?: unknown;
  shortName?: unknown;
  slug?: unknown;
  isAvailable?: unknown;
  isPreorderVAD?: unknown;
  price?: CitilinkPrice | unknown;
  maxCountInStock?: unknown;
  brand?: { name?: unknown } | unknown;
  category?: { name?: unknown; slug?: unknown } | unknown;
  properties?: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function mapCondition(name: string): Condition {
  if (/\bRet(?:ail)?\b/i.test(name) && !/(used|б\/у|уцен|refurb|восстанов)/i.test(name)) return 'new';
  return 'unknown';
}

function mapStock(productBase: CitilinkProductBase): Stock {
  if (productBase.isPreorderVAD === true) return 'preorder';
  if (productBase.isAvailable === true) return 'in_stock';
  if (productBase.isAvailable === false) return 'out';
  return 'unknown';
}

export class CitilinkAdapter implements Adapter {
  readonly key = 'citilink';
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(capture.bytes);
    const issues: Issue[] = [];
    const script = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(text);
    if (!script?.[1]) {
      issues.push({ code: 'NO_NEXT_DATA', severity: 'scope', detail: 'no __NEXT_DATA__ script on captured page' });
      return { rows: [], next: [], terminal: true, issues };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(script[1]);
    } catch {
      issues.push({ code: 'NEXT_DATA_PARSE_ERROR', severity: 'scope', detail: 'invalid __NEXT_DATA__ JSON' });
      return { rows: [], next: [], terminal: true, issues };
    }
    const initialState = record(record(record(parsed)?.props)?.initialState);
    const city = record(
      record(record(record(initialState?.layoutMain)?.cityList)?.payload)?.city,
    );
    const productBase = record(
      record(record(record(record(initialState?.productPage)?.productHeader)?.payload))?.productBase,
    ) as CitilinkProductBase | null;
    if (!productBase) {
      issues.push({ code: 'NO_PRODUCT_BASE', severity: 'scope', detail: 'productBase missing in initial state' });
      return { rows: [], next: [], terminal: true, issues };
    }
    const cityName = nonEmptyString(city?.name);
    const cityId = nonEmptyString(city?.id) ?? nonEmptyString(city?.spaceId);
    const regionEvidence = cityName ?? `scope:${scope.region ?? 'unknown'}`;
    if (scope.region && cityName !== scope.region) {
      issues.push({
        code: 'REGION_MISMATCH',
        severity: 'scope',
        locator: 'layoutMain.cityList.payload.city',
        detail: `city ${cityName ?? 'unknown'} does not match configured region ${scope.region}`,
      });
    }
    const title = nonEmptyString(productBase.name);
    const id = nonEmptyString(productBase.id);
    const priceObj = record(productBase.price);
    const price = nonEmptyString(priceObj?.current);
    const oldPrice = nonEmptyString(priceObj?.old);
    const clubPrice = nonEmptyString(priceObj?.club);
    const clubPriceViewType = nonEmptyString(priceObj?.clubPriceViewType);
    const currency = scope.country === 'RU' ? 'RUB' : null;
    if (!title) issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'name', detail: 'productBase.name missing' });
    if (!id) issues.push({ code: 'ID_MISSING', severity: 'row', locator: 'id', detail: 'productBase.id missing' });
    if (!price) issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'price.current', detail: 'regular price.current missing' });
    if (!currency) issues.push({ code: 'CURRENCY_UNKNOWN', severity: 'row', locator: 'scope.country', detail: 'no currency mapping for country' });
    const condition = title ? mapCondition(title) : 'unknown';
    if (condition === 'unknown') {
      issues.push({ code: 'CONDITION_UNVERIFIED', severity: 'row', locator: 'name', detail: 'no verified retail/new marker in title' });
    }
    const stock = mapStock(productBase);
    if (stock === 'unknown') {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'isAvailable', detail: 'availability flags absent or unknown' });
    }
    const mpn = title ? extractMpnFromTitle(title) : null;
    const brand = nonEmptyString(record(productBase.brand)?.name);
    const attrs: Record<string, string> = {
      productId: id ?? '',
      cityId: cityId ?? '',
      conditionRaw: 'Ret',
      oldPriceRaw: oldPrice ?? '',
      clubPriceRaw: clubPrice ?? '',
      clubPriceViewType: clubPriceViewType ?? '',
      maxCountInStock: nonEmptyString(productBase.maxCountInStock) ?? '',
    };
    const rows: Candidate[] =
      title && id
        ? [
            {
              itemKey: id,
              listingKey: `product:${id}`,
              sellerKey: 'citilink',
              sellerName: 'Citilink',
              url: capture.finalUrl,
              title,
              ...(brand ? { brand } : {}),
              mpn,
              attrs,
              condition,
              terms: 'regular',
              tax: 'unknown',
              stock,
              price,
              currency,
              shipping: null,
              regionEvidence,
              locator: 'next:productBase',
            },
          ]
        : [];
    return { rows, next: [], terminal: true, issues };
  }
}

export function citilinkSeeds(items: WatchlistItem[]): RequestSpec[] {
  return items.map((item) => ({
    key: `product:${item.productId}`,
    url: item.url,
    purpose: 'product' as const,
  }));
}
