import type { Adapter, Condition, DailyRequiredRequest, Issue, Page, Stock, Tax, Terms } from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import type { Market } from '../../markets.js';
import { sameRequiredRequest } from '../define.js';
import { collectJsonLdProducts, flattenOffers, isRecord, mapUsAvailability, mapUsCondition, nonBlank, parseJsonLdScripts, type JsonRecord } from '../us/structured.js';
import { evaluatePriceValidUntil } from '../us/validity.js';
import { pageFromIssues, runIntlDecode, type IntlExtractionContext } from './adapter-support.js';
import { parseStructuredAmount, type MoneyAmount } from './money.js';

export interface IntlPage extends IntlExtractionContext {
  readonly storeName: string;
  readonly issues: Issue[];
}

/** Every place the page states the fact; null = missing or unreadable there. All must be readable and agree. */
export type Seen<T> = readonly [T | null, ...(T | null)[]];

export interface ProductReading {
  title: string | null;
  brand: string | null;
  productId: Seen<string>;
  mpn: Seen<string>;
  /** At least two independent places on the page. */
  price: readonly [MoneyAmount | null, MoneyAmount | null, ...(MoneyAmount | null)[]];
  currency: Seen<string>;
  stock: Seen<Stock>;
  condition: Seen<Condition>;
  terms: Terms;
  tax: Tax;
  /** The page text that proves this country's store, or null. */
  regionEvidence: string | null;
  /** Alternative exact identity evidence when the shop does not print the global MPN (owner-approved: GTIN/name). */
  gtin?: Seen<string>;
  attrs?: Readonly<Record<string, string>>;
}

export type ReadProduct = (page: IntlPage) => ProductReading;

/** The one JSON-LD Product with its one plain Offer; structural problems go to page.issues. */
export function jsonLdProduct(page: IntlPage) {
  const add = (code: string, locator: string, detail: string): void => {
    page.issues.push({ code, severity: 'row', locator: `jsonld:${locator}`, detail });
  };
  const roots = parseJsonLdScripts(page.inert, page.issues);
  const products = collectJsonLdProducts(roots);
  if (products.length !== 1) add('STRUCTURE_UNRECOGNIZED', 'Product', `expected one Product, found ${products.length}`);
  const product: JsonRecord = products[0] ?? {};
  const { offers, unsupported } = flattenOffers(product['offers']);
  if (unsupported || offers.length !== 1) add('NO_OFFER_JSONLD', 'Product.offers', 'exactly one plain Offer required');
  const offer: JsonRecord = offers[0] ?? {};
  const url = nonBlank(offer['url'], 2048);
  if (offer['url'] !== undefined && (url === null || url !== page.route.url)) {
    add('PRODUCT_URL_MISMATCH', 'offers.url', 'Offer URL is not the reviewed route');
  }
  const validity = evaluatePriceValidUntil(offer['priceValidUntil'], page.capture, page.scope.timezone);
  if (validity !== 'valid') add(validity === 'expired' ? 'PRICE_EXPIRED' : 'PRICE_SEMANTICS_CHANGED', 'offers.priceValidUntil', `Offer validity is ${validity}`);
  const id = (v: unknown): string | null => nonBlank(typeof v === 'number' ? String(v) : v, 128);
  const brand = product['brand'];
  const currency = nonBlank(offer['priceCurrency'], 8);
  return {
    title: nonBlank(product['name']),
    brand: nonBlank(isRecord(brand) ? brand['name'] : brand, 128),
    sku: id(product['sku']),
    mpn: id(product['mpn']),
    price: currency === page.market.currency ? parseStructuredAmount(offer['price'], page.market.currency) : null,
    currency,
    stock: mapUsAvailability(offer['availability']),
    condition: mapUsCondition(offer['itemCondition']),
  };
}

const NOT_NEW = /\b(refurbished|renewed|open[ -]?box|pre-owned|used)\b|中古|整備済|リファービッシュ|중고|리퍼/i;

function assemble(page: IntlPage, r: ProductReading, identity?: { gtin?: string; namePatterns?: readonly RegExp[] }): Page {
  const { route, issues, market } = page;
  const fail = (code: string, field: string, detail: string): void => {
    issues.push({ code, severity: 'row', locator: `reading:${field}`, detail });
  };
  function one<T>(field: string, seen: readonly (T | null)[], id: (value: T) => string, missing: string, conflict = missing): T | null {
    const values = seen.filter((value): value is T => value !== null);
    if (values.length === 0 || values.length !== seen.length) fail(missing, field, `${field} is missing or unreadable`);
    else if (new Set(values.map(id)).size !== 1) fail(conflict, field, `${field} differs between places on the page`);
    else return values[0]!;
    return null;
  }
  const productId = one('productId', r.productId, String, 'PRODUCT_MISMATCH', 'IDENTITY_EVIDENCE_CONFLICT');
  const price = one('price', r.price, (v) => v.minor, 'PRICE_INVALID', 'PRICE_CONFLICT');
  const currency = one('currency', r.currency, String, 'PRICE_SEMANTICS_CHANGED');
  const stock = one('stock', r.stock, String, 'AVAILABILITY_UNKNOWN');
  const condition = one('condition', r.condition, String, 'CONDITION_UNKNOWN');
  if (productId !== null && productId !== route.productId) fail('PRODUCT_MISMATCH', 'productId', 'not the reviewed product ID');
  const mpnValues = r.mpn.filter((v): v is string => v !== null);
  const mpnMatch =
    mpnValues.length === r.mpn.length &&
    mpnValues.length > 0 &&
    mpnValues.every((v) => normalizeMpn(v ?? '') === normalizeMpn(route.mpn));
  const gtinValues = (r.gtin ?? []).filter((v): v is string => v !== null);
  const gtinMatch =
    identity?.gtin !== undefined &&
    r.gtin !== undefined &&
    gtinValues.length === r.gtin.length &&
    gtinValues.length > 0 &&
    gtinValues.every((v) => (v ?? '').replace(/\D/g, '') === identity.gtin!.replace(/\D/g, ''));
  const nameMatch =
    identity?.namePatterns !== undefined &&
    identity.namePatterns.length > 0 &&
    r.title !== null &&
    identity.namePatterns.every((pattern) => pattern.test(r.title!));
  const alternateConfigured = identity?.gtin !== undefined || identity?.namePatterns !== undefined;
  let identityBasis: string;
  if (mpnMatch) identityBasis = 'mpn';
  else if (alternateConfigured && gtinMatch && nameMatch) identityBasis = `gtin:${identity!.gtin},name:${identity!.namePatterns!.map((p) => p.source).join('|')}`;
  else if (alternateConfigured && identity?.gtin === undefined && nameMatch) identityBasis = `name:${identity!.namePatterns!.map((p) => p.source).join('|')}`;
  else {
    fail('PRODUCT_MISMATCH', 'mpn', 'not the reviewed MPN or approved GTIN/name');
    identityBasis = '';
  }
  if (currency !== null && currency !== market.currency) fail('PRICE_SEMANTICS_CHANGED', 'currency', `explicit ${market.currency} required`);
  if (stock === 'unknown') fail('AVAILABILITY_UNKNOWN', 'stock', 'recognized availability required');
  if ((condition !== null && condition !== 'new') || NOT_NEW.test(r.title ?? '')) fail('CONDITION_UNKNOWN', 'condition', 'explicit new condition required');
  if (r.terms !== 'regular') fail('PRICE_SEMANTICS_CHANGED', 'terms', 'price is not the regular price');
  if (r.title === null) fail('STRUCTURE_UNRECOGNIZED', 'title', 'product title is missing or ambiguous');
  if (r.regionEvidence === null) fail('REGION_EVIDENCE_UNVERIFIED', 'regionEvidence', `page does not prove a ${market.country} store`);
  if (issues.length > 0 || r.title === null || price === null || stock === null || r.regionEvidence === null) return pageFromIssues(issues, null);
  return pageFromIssues([], {
    itemKey: route.productId,
    listingKey: route.key,
    sellerKey: route.sellerKey,
    sellerName: page.storeName,
    url: route.url,
    title: r.title,
    ...(r.brand === null ? {} : { brand: r.brand }),
    mpn: route.mpn,
    attrs: {
      ...r.attrs,
      productId: route.productId,
      printedMpn: mpnValues[0] ?? '',
      identityBasis,
      regionStatus: 'verified',
      regionBasis: r.regionEvidence,
    },
    condition: 'new',
    terms: 'regular',
    tax: r.tax,
    stock,
    price: price.decimal,
    currency: market.currency,
    shipping: null,
    regionEvidence: `${market.country}-online`,
    locator: 'product-page',
  });
}

export interface IntlIdentity {
  readonly gtin?: string;
  readonly namePatterns?: readonly RegExp[];
}

/** Returns AdapterRecipe.make: a fresh adapter per call. */
export function intlProductPage(o: {
  request: DailyRequiredRequest;
  moreRequests?: readonly DailyRequiredRequest[];
  storeName: string;
  market: Market;
  read: ReadProduct;
  identity?: IntlIdentity;
  identityFor?: (request: DailyRequiredRequest) => IntlIdentity | undefined;
}): (version: string) => Adapter {
  const requests = [o.request, ...(o.moreRequests ?? [])];
  const extract = (ctx: IntlExtractionContext): Page => {
    const page: IntlPage = { ...ctx, storeName: o.storeName, issues: [] };
    const reading = o.read(page);
    const identity = o.identityFor ? o.identityFor(ctx.route) : o.identity;
    return page.issues.length > 0 ? pageFromIssues(page.issues, null) : assemble(page, reading, identity);
  };
  return (version) => ({
    key: o.request.sellerKey,
    version,
    decode: (scope, capture) => runIntlDecode(o.request, scope, capture, null, o.market, extract),
    decodeRequired: (scope, capture, required) => {
      if (requests.length === 1) return runIntlDecode(o.request, scope, capture, required, o.market, extract);
      const route = requests.find((item) => sameRequiredRequest(item, required));
      if (!route) {
        return pageFromIssues(
          [{ code: 'PRODUCT_URL_MISMATCH', severity: 'scope', locator: 'required', detail: 'reviewed request does not match a reviewed product request' }],
          null,
        );
      }
      return runIntlDecode(route, scope, capture, route, o.market, extract);
    },
  });
}
