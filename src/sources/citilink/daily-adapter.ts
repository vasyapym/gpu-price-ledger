import type {
  Adapter,
  Candidate,
  Capture,
  Condition,
  DailyRequiredRequest,
  Issue,
  Page,
  SourceScope,
  Stock,
} from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import { parseMoney } from '../../domain/money.js';
import {
  HtmlDocumentError,
  parseInertHtml,
  screenInertDenial,
} from '../html-document.js';

type JsonRecord = Record<string, unknown>;

const PRICE_KEYS = new Set([
  'current',
  'old',
  'club',
  'clubPriceViewType',
  'discount',
  'isFairPrice',
  'bonusPoints',
  'sbpBouns',
  'sbpBonus',
  'currency',
  'currencyCode',
]);

const SELLER_KEYS = ['seller', 'supplier', 'merchant', 'counterparty', 'thirdPartySeller'];

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').trim();
  return normalized.length > 0 ? normalized : null;
}

function boundedString(value: unknown, max: number): string | null {
  const s = clean(value);
  if (!s || s.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)) return null;
  return s;
}

function pathProduct(url: string, source: 'regard' | 'citilink'): { slug: string; productId: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const origin = source === 'regard' ? 'https://www.regard.ru' : 'https://www.citilink.ru';
  if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash || (parsed.port && parsed.port !== '')) return null;
  const match =
    source === 'regard'
      ? /^\/product\/([1-9]\d*)\/([a-z0-9-]+)$/.exec(parsed.pathname)
      : /^\/product\/([a-z0-9-]+)-([1-9]\d*)\/$/.exec(parsed.pathname);
  if (!match) return null;
  return source === 'regard'
    ? { productId: match[1]!, slug: match[2]! }
    : { slug: match[1]!, productId: match[2]! };
}

function titleMpn(title: string): string | null {
  const normalized = title.normalize('NFKC');
  const matches = [...normalized.matchAll(/\[([^\]]+)\]/g)].map((m) => normalizeMpn(m[1] ?? ''));
  if (matches.length !== 1) return null;
  const value = matches[0]!;
  return value.length > 0 && value.length <= 128 ? value : null;
}

function conditionFromTitle(title: string): Condition | null {
  if (/\bRet(?:ail)?\b/i.test(title) && !/(used|б\/у|уцен|refurb|восстанов|б\/у)/i.test(title)) return 'new';
  return null;
}

function parseCitilinkInteger(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) && value.length <= 24) return value;
  return null;
}

function explicitCurrency(value: unknown): string | null | 'invalid' {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim().toUpperCase() === 'RUB') return 'RUB';
  const obj = record(value);
  if (obj) {
    const code = clean(obj.code) ?? clean(obj.id) ?? clean(obj.name) ?? clean(obj.currencyCode);
    if (code && code.toUpperCase() === 'RUB') return 'RUB';
  }
  return 'invalid';
}

function identityConflicts(boardSlug: string, title: string, brand: string | null): boolean {
  const compactTitle = title.normalize('NFKC').toUpperCase().replace(/\s+/g, '');
  const slug = boardSlug.toLowerCase();
  if (brand) {
    const brandToken = brand.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (brandToken && !slug.startsWith(brandToken)) return true;
  }
  const model = /(rtx|rx)(\d{4})(ti)?/.exec(slug);
  if (model) {
    const expected = `${model[1]}${model[2]}${model[3] ?? ''}`.toUpperCase();
    if (!compactTitle.includes(expected)) return true;
    if (!model[3] && new RegExp(`${model[1]}${model[2]}TI`).test(compactTitle)) return true;
  }
  const cap = /(?:^|-|o)(\d{2})g(?:b)?(?:-|$)/.exec(slug);
  const expectedGb = cap?.[1];
  if (expectedGb) {
    const normalizedCyr = compactTitle.replace(/ГБ/g, 'GB');
    if (!new RegExp(`(?:^|[^0-9])${expectedGb}GB`).test(normalizedCyr)) return true;
  }
  return false;
}

export class StrictCitilinkDailyAdapter implements Adapter {
  readonly key = 'citilink';
  readonly version: string;

  constructor(version = '2.0.0') {
    this.version = version;
  }

  decode(_scope: SourceScope, _capture: Capture): Page {
    throw new Error('REVIEWED_REQUIRED_REQUEST_REQUIRED: strict Citilink decoder needs the reviewed request');
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    const issues: Issue[] = [];
    const fail = (code: string, detail: string, locator = 'document'): Page => ({
      rows: [],
      next: [],
      terminal: true,
      issues: [...issues, { code, severity: 'scope', locator, detail }],
    });

    if (capture.requestKey !== required.key || capture.url !== required.url || capture.finalUrl !== required.url) {
      return fail('PRODUCT_URL_MISMATCH', 'capture request identity does not match reviewed request');
    }
    const reviewedPath = pathProduct(required.url, 'citilink');
    if (!reviewedPath || reviewedPath.productId !== required.productId) {
      return fail('PRODUCT_URL_MISMATCH', 'reviewed request URL does not match source path rules');
    }
    let doc;
    try {
      doc = parseInertHtml(capture.bytes);
    } catch (error) {
      const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
      return fail(code, 'HTML document could not be decoded inertly');
    }
    const denial = screenInertDenial(doc);
    if (denial) return fail(denial, 'page class is a challenge or denial/interstitial');

    for (const href of doc.canonicalLinks) {
      const expectedPathname = new URL(required.url).pathname;
      if (href !== required.url && href !== expectedPathname) {
        return fail('PRODUCT_URL_MISMATCH', 'canonical link disagrees with reviewed product URL');
      }
    }

    const nextScripts = doc.scripts.filter((script) => script.id === '__NEXT_DATA__');
    if (nextScripts.length === 0) return fail('STRUCTURE_UNRECOGNIZED', 'no __NEXT_DATA__ script');
    if (nextScripts.length > 1) return fail('STRUCTURE_UNRECOGNIZED', 'duplicate __NEXT_DATA__ scripts');
    const script = nextScripts[0]!;
    const essence = (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
    if (script.hasSrc || !script.hasStartTag || !script.hasEndTag) {
      return fail('STRUCTURE_UNRECOGNIZED', '__NEXT_DATA__ script is external or incomplete');
    }
    if (essence !== 'application/json') {
      return fail('UNSUPPORTED_MEDIA', '__NEXT_DATA__ script has unsupported MIME type');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.text);
    } catch {
      return fail('NEXT_DATA_PARSE_ERROR', '__NEXT_DATA__ is not valid JSON');
    }

    const root = record(parsed);
    const props = record(root?.props);
    const initialState = record(props?.initialState);
    const city = record(
      record(record(record(initialState?.layoutMain)?.cityList)?.payload)?.city,
    );
    const productBase = record(
      record(record(record(record(initialState?.productPage)?.productHeader)?.payload)?.productBase),
    );

    if (!productBase) {
      const titleAndHeading = `${doc.title} ${doc.headings.join(' ')}`.toLowerCase();
      if (/(каталог|поиск|search|not found|404|ошибка)/i.test(titleAndHeading)) {
        return fail('WRONG_PAGE_CLASS', 'page is a category/search/error document without the reviewed product state');
      }
      return fail('STRUCTURE_UNRECOGNIZED', 'authoritative productBase path missing');
    }

    const selected = record(city);
    if (!selected) {
      issues.push({
        code: 'REGION_EVIDENCE_MISSING',
        severity: 'scope',
        locator: 'layoutMain.cityList.payload.city',
        detail: 'selected city is missing from the authoritative state',
      });
    } else {
      const ids = ['id', 'spaceId']
        .filter((key) => Object.hasOwn(selected, key))
        .map((key) => clean(selected[key]));
      const name = clean(selected.name);
      const cityOK =
        ids.length > 0 &&
        ids.every((value) => value === 'msk_cl') &&
        name === (scope.region ?? 'Москва');
      if (!cityOK) {
        const missing = ids.length === 0 || name === null;
        issues.push({
          code: missing ? 'REGION_EVIDENCE_MISSING' : 'REGION_MISMATCH',
          severity: 'scope',
          locator: 'layoutMain.cityList.payload.city',
          detail: !missing
            ? `selected city ${String(selected.id ?? selected.spaceId ?? '')}/${name ?? ''} is not the reviewed Moscow selection`
            : 'selected city id/name is missing or contradictory',
        });
      }
    }
    const cityIds = selected
      ? ['id', 'spaceId'].filter((key) => Object.hasOwn(selected, key)).map((key) => clean(selected[key]))
      : [];
    const cityName = clean(selected?.name);
    const cityOK =
      selected !== null &&
      cityIds.length > 0 &&
      cityIds.every((value) => value === 'msk_cl') &&
      cityName === (scope.region ?? 'Москва');

    const idRaw = productBase.id;
    const productId =
      typeof idRaw === 'string' && /^[1-9]\d*$/.test(idRaw)
        ? idRaw
        : typeof idRaw === 'number' && Number.isSafeInteger(idRaw) && idRaw > 0
          ? String(idRaw)
          : null;
    if (productId !== required.productId) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'scope', locator: 'productBase.id', detail: 'productBase.id differs from reviewed request' });
    }

    const title = boundedString(productBase.name, 1024);
    if (!title) issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'name', detail: 'productBase.name missing or invalid' });
    const mpn = title ? titleMpn(title) : null;
    if (title && !mpn) {
      issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'name', detail: 'unique bracketed MPN missing' });
    } else if (mpn && mpn !== normalizeMpn(required.mpn)) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'name', detail: 'MPN differs from reviewed request' });
    }

    const brandObj = record(productBase.brand);
    const brand = brandObj ? boundedString(brandObj.name, 128) : null;
    if (title && identityConflicts(required.boardSlug, title, brand)) {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'name', detail: 'authoritative title/brand contradicts reviewed board identity' });
    }
    const category = record(productBase.category);
    const categorySlug = category ? clean(category.slug) : null;
    if (categorySlug && categorySlug !== 'videokarty') {
      issues.push({ code: 'WRONG_PAGE_CLASS', severity: 'scope', locator: 'productBase.category.slug', detail: 'authoritative category is not reviewed videokarty' });
    }

    const observedSlug = clean(productBase.slug);
    const slugKey = (value: string) => value.toLowerCase().replace(/-/g, '');
    if (observedSlug && slugKey(observedSlug) !== slugKey(reviewedPath.slug)) {
      issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'productBase.slug', detail: 'product slug differs from reviewed URL path slug' });
    }

    for (const key of SELLER_KEYS) {
      if (Object.hasOwn(productBase, key) && productBase[key] !== null && productBase[key] !== undefined) {
        issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: key, detail: 'new counterparty field requires reviewed seller rule' });
      }
    }

    const priceObj = record(productBase.price);
    let price: string | null = null;
    let currency = 'RUB';
    let currencyBasis = 'reviewed_ru_schema';
    const currentRaw = priceObj?.current;
    if (!priceObj) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'price', detail: 'productBase.price missing' });
    } else {
      const unknownKeys = Object.keys(priceObj).filter((key) => !PRICE_KEYS.has(key));
      if (unknownKeys.length > 0) {
        issues.push({ code: 'PRICE_SCHEMA_CHANGED', severity: 'row', locator: 'price', detail: `unreviewed price keys: ${unknownKeys.slice(0, 5).join(',')}` });
      }
      for (const key of ['currency', 'currencyCode']) {
        if (Object.hasOwn(priceObj, key)) {
          const explicit = explicitCurrency(priceObj[key]);
          if (explicit === 'invalid') {
            issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: `price.${key}`, detail: 'unsupported explicit currency' });
          } else if (explicit === 'RUB') {
            currency = 'RUB';
            currencyBasis = 'observed';
          }
        }
      }
      for (const key of ['old', 'club']) {
        if (Object.hasOwn(priceObj, key) && priceObj[key] !== null && priceObj[key] !== undefined) {
          if (parseCitilinkInteger(priceObj[key]) === null) {
            issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: `price.${key}`, detail: `diagnostic price.${key} is not a nonnegative integer` });
          }
        }
      }
      if (currentRaw !== undefined && currentRaw !== null) {
        const canonical = parseCitilinkInteger(currentRaw);
        if (canonical === null) {
          issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.current', detail: 'current price is not a positive integral RUB amount' });
        } else {
          try {
            const parsedPrice = parseMoney(canonical, 'RUB');
            if (BigInt(parsedPrice.minor) > 0n) price = canonical;
            else issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.current', detail: 'current price must be strictly positive' });
          } catch {
            issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.current', detail: 'current price is outside supported money range' });
          }
        }
      }
    }
    for (const key of ['currency', 'currencyCode']) {
      if (Object.hasOwn(productBase, key)) {
        const explicit = explicitCurrency(productBase[key]);
        if (explicit === 'invalid') {
          issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: key, detail: 'unsupported explicit product currency' });
        } else if (explicit === 'RUB') currencyBasis = 'observed';
      }
    }

    const condition = title ? conditionFromTitle(title) : null;
    if (!condition) {
      issues.push({ code: 'CONDITION_UNVERIFIED', severity: 'row', locator: 'name', detail: 'reviewed Ret/new marker missing or used evidence present' });
    }

    let stock: Stock = 'unknown';
    if (typeof productBase.isAvailable !== 'boolean') {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'isAvailable', detail: 'explicit boolean isAvailable required' });
    } else if (Object.hasOwn(productBase, 'isPreorderVAD') && typeof productBase.isPreorderVAD !== 'boolean') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'isPreorderVAD', detail: 'isPreorderVAD must be boolean when supplied' });
    } else if (productBase.isPreorderVAD === true) {
      stock = 'preorder';
    } else {
      stock = productBase.isAvailable ? 'in_stock' : 'out';
    }
    if (Object.hasOwn(productBase, 'maxCountInStock') && productBase.maxCountInStock !== null && productBase.maxCountInStock !== undefined) {
      const count = parseCitilinkInteger(productBase.maxCountInStock);
      if (count === null) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'maxCountInStock', detail: 'stock diagnostic counter is not a nonnegative integer' });
      } else if (stock === 'in_stock' && count === '0') {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'maxCountInStock', detail: 'explicit available=true with zero product counter requires commissioning' });
      }
    }

    const priceMissing = price === null;
    if (priceMissing) {
      if (stock === 'out') {
        issues.push({ code: 'OUT_OF_STOCK_PRICE_UNREPRESENTABLE', severity: 'row', locator: 'price.current', detail: 'explicit out-of-stock product has no representable current price' });
      } else if (issues.every((issue) => issue.code !== 'PRICE_INVALID' && issue.code !== 'PRICE_SCHEMA_CHANGED' && issue.code !== 'PRICE_SEMANTICS_CHANGED')) {
        issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'price.current', detail: 'regular price.current missing' });
      }
    }

    const locator = 'next:productBase';
    if (!title || !productId) return { rows: [], next: [], terminal: true, issues };
    const row: Candidate = {
      itemKey: required.productId,
      listingKey: `product:${required.productId}`,
      sellerKey: required.sellerKey,
      sellerName: 'Citilink',
      url: required.url,
      title,
      ...(brand ? { brand } : {}),
      mpn,
      attrs: {
        productId: required.productId,
        cityId: [...new Set(cityIds.filter((v): v is string => v !== null))].join(','),
        cityName: cityName ?? '',
        regionStatus: cityOK ? 'verified' : 'invalid',
        conditionRaw: 'Ret',
        oldPriceRaw: priceObj ? (parseCitilinkInteger(priceObj.old) ?? '') : '',
        clubPriceRaw: priceObj ? (parseCitilinkInteger(priceObj.club) ?? '') : '',
        sellerBasis: 'reviewed_retailer_no_separate_seller',
        currencyBasis,
        priceBasis: 'observed_productBase_current',
        locator,
      },
      condition: condition ?? 'unknown',
      terms: 'regular',
      tax: 'unknown',
      stock,
      price,
      currency,
      shipping: null,
      regionEvidence: cityOK ? (cityName ?? '') : (`${cityIds.join(',')}:${cityName ?? ''}` || 'missing'),
      locator,
    };
    return { rows: [row], next: [], terminal: true, issues };
  }
}
