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
  type InertDocument,
} from '../html-document.js';

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function nonBlank(value: unknown, max = 1024): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').trim();
  if (!normalized || normalized.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(normalized)) {
    return null;
  }
  return normalized;
}

function isProductType(value: unknown): boolean {
  if (value === 'Product') return true;
  if (Array.isArray(value)) return value.some((entry) => entry === 'Product');
  return false;
}

function isOfferType(value: unknown): boolean {
  if (value === 'Offer') return true;
  if (Array.isArray(value)) return value.some((entry) => entry === 'Offer');
  return false;
}

function findProducts(value: unknown, out: JsonRecord[], depth = 0): void {
  if (depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value) findProducts(item, out, depth + 1);
    return;
  }
  const obj = record(value);
  if (!obj) return;
  if (isProductType(obj['@type'])) out.push(obj);
  if (Object.hasOwn(obj, '@graph')) findProducts(obj['@graph'], out, depth + 1);
}

function schemaTerm(value: unknown, allowed: readonly string[]): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const prefix = /^https?:\/\/schema\.org\/(.+)$/i.exec(trimmed);
  const term = prefix ? prefix[1]! : trimmed;
  return allowed.includes(term) ? term : null;
}

function mapCondition(value: unknown): Condition | null {
  const term = schemaTerm(value, ['NewCondition', 'UsedCondition', 'RefurbishedCondition']);
  if (term === 'NewCondition') return 'new';
  if (term === 'UsedCondition') return 'used';
  if (term === 'RefurbishedCondition') return 'refurbished';
  return null;
}

function mapStock(value: unknown): Stock | null {
  const term = schemaTerm(value, ['InStock', 'OutOfStock', 'PreOrder', 'BackOrder']);
  if (term === 'InStock') return 'in_stock';
  if (term === 'OutOfStock') return 'out';
  if (term === 'PreOrder' || term === 'BackOrder') return 'preorder';
  return null;
}

function canonicalSku(value: unknown): string | null {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

interface RegardOffer extends JsonRecord {
  '@type'?: unknown;
  url?: unknown;
  price?: unknown;
  priceCurrency?: unknown;
  availability?: unknown;
  itemCondition?: unknown;
  seller?: unknown;
}

function selectSingleOffer(raw: unknown): { offer: RegardOffer | null; ambiguous: boolean } {
  if (Array.isArray(raw)) {
    if (raw.length !== 1) return { offer: null, ambiguous: raw.length > 1 };
    return selectSingleOffer(raw[0]);
  }
  const offer = record(raw) as RegardOffer | null;
  if (!offer) return { offer: null, ambiguous: false };
  if (!isOfferType(offer['@type'])) return { offer: null, ambiguous: false };
  return { offer, ambiguous: false };
}

function finalParenthesizedMpn(title: string): string | null {
  const match = /\(([^()]+)\)\s*$/.exec(title.normalize('NFKC'));
  if (!match?.[1]) return null;
  const normalized = normalizeMpn(match[1]);
  return normalized.length > 0 && normalized.length <= 128 ? normalized : null;
}

function predecessorZero(value: unknown): boolean {
  return value !== null && value !== undefined;
}

export interface RegardRegionEvidence {
  verified: boolean;
  townId: string | null;
  townName: string | null;
  scheduleCityId: string | null;
}

const REGARD_MOSCOW_TOWN_ID = '44';
const REGARD_MOSCOW_TOWN_NAME = 'Москва';

function canonicalTownId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  return null;
}

/**
 * Reviewed Regard Moscow price-region rule: the page assigns town 44 (Москва) in
 * `town.cookieTownId` and selects city 44 in `meta.schedule.cityId`. `townsHits` is a
 * geolocation-dependent suggestion list; when it names town 44 it must name Москва / country 1
 * exactly once, and when it omits town 44 the two selected-city ids still prove the region.
 * Missing or mismatched state stays fail-closed.
 */
export function readRegardRegionEvidence(doc: InertDocument): RegardRegionEvidence {
  const unverified = (
    townId: string | null = null,
    scheduleCityId: string | null = null,
  ): RegardRegionEvidence => ({
    verified: false,
    townId,
    townName: null,
    scheduleCityId,
  });
  const scripts = doc.scripts.filter((script) => script.id === '__NEXT_DATA__');
  if (scripts.length !== 1) return unverified();
  const script = scripts[0]!;
  const essence = (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (essence !== 'application/json' || script.hasSrc || !script.hasStartTag || !script.hasEndTag) {
    return unverified();
  }
  if (script.text.trim().length === 0) return unverified();
  let parsed: unknown;
  try {
    parsed = JSON.parse(script.text);
  } catch {
    return unverified();
  }
  const root = record(parsed);
  const props = record(root?.props);
  const initialState = record(props?.initialState);
  const town = record(initialState?.town);
  const schedule = record(record(initialState?.meta)?.schedule);
  const townId = canonicalTownId(town?.cookieTownId);
  const scheduleCityId = canonicalTownId(schedule?.cityId);
  if (townId !== REGARD_MOSCOW_TOWN_ID || scheduleCityId !== REGARD_MOSCOW_TOWN_ID) {
    return unverified(townId, scheduleCityId);
  }
  if (!Array.isArray(town?.townsHits)) return unverified(townId, scheduleCityId);
  const matches = town.townsHits
    .map((entry) => record(entry))
    .filter(
      (entry): entry is JsonRecord =>
        entry !== null && canonicalTownId(entry.id) === REGARD_MOSCOW_TOWN_ID,
    );
  if (matches.length > 1) return unverified(townId, scheduleCityId);
  let townName = REGARD_MOSCOW_TOWN_NAME;
  if (matches.length === 1) {
    const matchedName = nonBlank(matches[0]!.name, 128);
    if (matchedName !== REGARD_MOSCOW_TOWN_NAME || matches[0]!.country_id !== 1) {
      return unverified(townId, scheduleCityId);
    }
    townName = matchedName;
  }
  return { verified: true, townId, townName, scheduleCityId };
}

export class StrictRegardDailyAdapter implements Adapter {
  readonly key = 'regard';
  readonly version: string;

  constructor(version = '3.0.0') {
    this.version = version;
  }

  decode(_scope: SourceScope, _capture: Capture): Page {
    throw new Error('REVIEWED_REQUIRED_REQUEST_REQUIRED: strict Regard decoder needs the reviewed request');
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
    let doc;
    try {
      doc = parseInertHtml(capture.bytes);
    } catch (error) {
      const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
      return fail(code, 'HTML document could not be decoded inertly');
    }
    const denial = screenInertDenial(doc);
    if (denial) return fail(denial, 'page class is a challenge or denial/interstitial');
    const region = readRegardRegionEvidence(doc);
    const regionVerified = region.verified && region.townName === scope.region;

    const ldScripts = doc.scripts.filter((script) => {
      const essence = (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
      return essence === 'application/ld+json';
    });
    if (ldScripts.length === 0) return fail('STRUCTURE_UNRECOGNIZED', 'no authoritative JSON-LD scripts');

    const products: JsonRecord[] = [];
    for (const script of ldScripts) {
      if (script.hasSrc || !script.hasStartTag || !script.hasEndTag) {
        return fail('STRUCTURE_UNRECOGNIZED', 'authoritative JSON-LD script is external or incomplete');
      }
      if (script.text.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(script.text);
      } catch {
        return fail('JSONLD_PARSE_ERROR', 'authoritative JSON-LD script is not valid JSON');
      }
      findProducts(parsed, products);
    }
    if (products.length === 0) return fail('STRUCTURE_UNRECOGNIZED', 'no Product JSON-LD node');

    const skuMatches = products.filter((product) => canonicalSku(product.sku) === required.productId);
    if (skuMatches.length === 0) {
      return fail('PRODUCT_MISMATCH', 'no Product JSON-LD with the required SKU');
    }
    if (skuMatches.length > 1) return fail('AMBIGUOUS_PRODUCT', 'multiple Product JSON-LD nodes match the required SKU');
    const product = skuMatches[0]!;

    const offerSelection = selectSingleOffer(product.offers);
    if (offerSelection.ambiguous) return fail('AMBIGUOUS_OFFER', 'multiple competing offers are present');
    if (!offerSelection.offer) return fail('NO_OFFER_JSONLD', 'single explicit Offer is missing');
    const offer = offerSelection.offer;

    const title = nonBlank(product.name);
    if (!title) issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'name', detail: 'Product.name missing or invalid' });

    const mpn = title ? finalParenthesizedMpn(title) : null;
    if (title && !mpn) {
      issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'name', detail: 'final parenthesized MPN missing' });
    } else if (mpn && mpn !== normalizeMpn(required.mpn)) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'name', detail: 'MPN differs from reviewed request' });
    }
    const structuredMpn = product.mpn;
    if (predecessorZero(structuredMpn)) {
      if (typeof structuredMpn !== 'string' || normalizeMpn(structuredMpn) !== normalizeMpn(required.mpn)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'mpn', detail: 'structured MPN conflicts with reviewed request' });
      }
    }

    const seller = record(offer.seller);
    const sellerName = nonBlank(seller?.name, 256);
    if (!sellerName || sellerName.toLowerCase() !== 'regard') {
      issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'offers.seller', detail: 'explicit Regard seller missing or conflicting' });
    } else if (seller && Object.hasOwn(seller, '@type')) {
      const sellerType = seller['@type'];
      const organization = sellerType === 'Organization' || (Array.isArray(sellerType) && sellerType.includes('Organization'));
      if (!organization) {
        issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'offers.seller', detail: 'seller type is not Organization' });
      }
    }

    const offerUrl = nonBlank(offer.url, 2048);
    if (offerUrl !== required.url) {
      issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'offers.url', detail: 'offer URL is not the exact reviewed URL' });
    }

    const currency = nonBlank(offer.priceCurrency, 8);
    if (currency !== 'RUB') {
      issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'offers.priceCurrency', detail: 'explicit RUB currency required' });
    }

    const priceRaw = nonBlank(offer.price, 32);
    let price: string | null = null;
    let priceValid = false;
    if (typeof offer.price === 'string' && priceRaw) {
      if (/^(0|[1-9]\d*)(?:\.\d{1,2})?$/.test(priceRaw) && priceRaw.length <= 24) {
        try {
          const parsed = parseMoney(priceRaw, 'RUB');
          if (BigInt(parsed.minor) > 0n) {
            price = priceRaw;
            priceValid = true;
          }
        } catch {
          priceValid = false;
        }
      }
    }
    if (!priceValid) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'offers.price', detail: 'ordinary positive RUB price missing or malformed' });
    }

    const condition = mapCondition(offer.itemCondition);
    if (!condition) {
      issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'offers.itemCondition', detail: 'explicit recognized NewCondition required' });
    } else if (condition !== 'new') {
      issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'offers.itemCondition', detail: 'used/refurbished item is not eligible' });
    }
    const stock = mapStock(offer.availability);
    if (!stock) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'offers.availability', detail: 'explicit recognized availability required' });
    }

    if (!regionVerified) {
      issues.push({
        code: 'REGION_EVIDENCE_UNVERIFIED',
        severity: 'scope',
        locator: 'props.initialState.town.cookieTownId',
        detail:
          'Regard reviewed Moscow town evidence (cookieTownId 44 with schedule cityId 44) missing or mismatched',
      });
    }

    const locator = 'jsonld:Product';
    if (!title || !offerUrl) {
      return { rows: [], next: [], terminal: true, issues };
    }
    const row: Candidate = {
      itemKey: required.productId,
      listingKey: `product:${required.productId}`,
      sellerKey: required.sellerKey,
      sellerName: sellerName ?? '',
      url: required.url,
      title,
      ...(typeof product.brand === 'object' && record(product.brand)?.name
        ? { brand: String(record(product.brand)!.name) }
        : typeof product.brand === 'string'
          ? { brand: product.brand }
          : {}),
      mpn,
      attrs: {
        sku: required.productId,
        availabilityRaw: typeof offer.availability === 'string' ? offer.availability : '',
        conditionRaw: typeof offer.itemCondition === 'string' ? offer.itemCondition : '',
        regionStatus: regionVerified ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED',
        priceBasis: 'observed_jsonld_offer',
        locator,
      },
      condition: condition ?? 'unknown',
      terms: 'regular',
      tax: 'unknown',
      stock: stock ?? 'unknown',
      price,
      currency: currency ?? '',
      shipping: null,
      regionEvidence: regionVerified ? (region.townName ?? scope.region ?? '') : 'unverified:regard-live',
      locator,
    };
    return { rows: [row], next: [], terminal: true, issues };
  }
}
