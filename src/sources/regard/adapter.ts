import type { Adapter, Candidate, Capture, Condition, Issue, Page, RequestSpec, SourceScope, Stock, Terms } from '../../domain/adapter.js';
import { extractMpnFromTitle } from '../../domain/identity.js';

interface WatchlistItem {
  mpn: string;
  productId: string;
  url: string;
}

interface RegardOffer {
  '@type'?: unknown;
  url?: unknown;
  price?: unknown;
  priceCurrency?: unknown;
  availability?: unknown;
  itemCondition?: unknown;
  seller?: { name?: unknown } | unknown;
}

interface RegardProduct {
  name?: unknown;
  sku?: unknown;
  offers?: unknown;
}

function findProduct(value: unknown): RegardProduct | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findProduct(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record['@type'] === 'Product') return record as RegardProduct;
    if ('@graph' in record) return findProduct(record['@graph']);
  }
  return null;
}

function pickOffer(offers: unknown): RegardOffer | null {
  if (Array.isArray(offers)) {
    for (const offer of offers) {
      const picked = pickOffer(offer);
      if (picked) return picked;
    }
    return null;
  }
  if (offers && typeof offers === 'object') {
    const value = offers as RegardOffer;
    if (typeof value['@type'] === 'string' && value['@type'] === 'Offer') return value;
    if (value['@type'] === undefined) return value;
  }
  return null;
}

function mapCondition(value: unknown): Condition {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.toLowerCase();
  if (normalized.endsWith('/newcondition') || normalized === 'new' || normalized === 'newcondition') return 'new';
  if (normalized.endsWith('/usedcondition') || normalized === 'used') return 'used';
  if (normalized.endsWith('/refurbishedcondition') || normalized === 'refurbished') return 'refurbished';
  return 'unknown';
}

function mapStock(value: unknown): Stock {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.toLowerCase();
  if (normalized.endsWith('/instock') || normalized === 'instock') return 'in_stock';
  if (normalized.endsWith('/outofstock') || normalized === 'outofstock') return 'out';
  if (normalized.includes('preorder') || normalized.includes('backorder')) return 'preorder';
  return 'unknown';
}

function strings(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export class RegardAdapter implements Adapter {
  readonly key = 'regard';
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(capture.bytes);
    const issues: Issue[] = [];
    const scripts = [...text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    let product: RegardProduct | null = null;
    for (const match of scripts) {
      const raw = match[1];
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        const found = findProduct(parsed);
        if (found) {
          product = found;
          break;
        }
      } catch {
        issues.push({ code: 'JSONLD_PARSE_ERROR', severity: 'scope', detail: 'invalid JSON-LD script' });
      }
    }
    if (!product) {
      issues.push({ code: 'NO_PRODUCT_JSONLD', severity: 'scope', detail: 'no Product JSON-LD on captured page' });
      return { rows: [], next: [], terminal: true, issues };
    }
    const offer = pickOffer(product.offers);
    if (!offer) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'scope', detail: 'no Offer in Product JSON-LD' });
      return { rows: [], next: [], terminal: true, issues };
    }
    const title = strings(product.name);
    const skuRaw = product.sku;
    const sku = typeof skuRaw === 'string' || typeof skuRaw === 'number' ? String(skuRaw) : null;
    const url = strings(offer.url) ?? capture.finalUrl;
    const price = strings(offer.price);
    const currency = strings(offer.priceCurrency);
    const sellerName = strings((offer.seller as { name?: unknown } | undefined)?.name) ?? 'Regard';
    const availability = strings(offer.availability);
    const conditionRaw = strings(offer.itemCondition);
    const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1] ?? '';
    const regionEvidence = scope.region && titleTag.includes(scope.region) ? scope.region : `scope:${scope.region ?? 'unknown'}`;
    if (scope.region && !titleTag.includes(scope.region)) {
      issues.push({
        code: 'REGION_MISMATCH',
        severity: 'scope',
        locator: 'title',
        detail: `page title does not contain configured region ${scope.region}`,
      });
    }
    if (!title) issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'name', detail: 'Product.name missing' });
    if (!sku) issues.push({ code: 'SKU_MISSING', severity: 'row', locator: 'sku', detail: 'Product.sku missing' });
    if (!price) issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'offers.price', detail: 'Offer.price missing' });
    if (!currency) issues.push({ code: 'CURRENCY_MISSING', severity: 'row', locator: 'offers.priceCurrency', detail: 'Offer.priceCurrency missing' });
    const mpn = title ? extractMpnFromTitle(title) : null;
    if (title && !mpn) issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'name', detail: 'MPN token absent from title' });
    const condition = mapCondition(conditionRaw);
    const stock = mapStock(availability);
    if (condition === 'unknown') {
      issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'offers.itemCondition', detail: 'unrecognized or missing itemCondition' });
    }
    if (stock === 'unknown') {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'offers.availability', detail: 'unrecognized or missing availability' });
    }
    const terms: Terms = 'regular';
    const rows: Candidate[] =
      title && sku
        ? [
            {
              itemKey: sku,
              listingKey: `product:${sku}`,
              sellerKey: 'regard',
              sellerName,
              url,
              title,
              mpn,
              attrs: {
                sku,
                availabilityRaw: availability ?? '',
                conditionRaw: conditionRaw ?? '',
                sourceTitle: titleTag.trim(),
              },
              condition,
              terms,
              tax: 'unknown',
              stock,
              price,
              currency,
              shipping: null,
              regionEvidence,
              locator: 'jsonld:Product',
            },
          ]
        : [];
    return { rows, next: [], terminal: true, issues };
  }
}

export function regardSeeds(items: WatchlistItem[]): RequestSpec[] {
  return items.map((item) => ({
    key: `product:${item.productId}`,
    url: item.url,
    purpose: 'product' as const,
  }));
}
