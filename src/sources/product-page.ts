import type { Adapter, Condition, DailyRequiredRequest, Issue, Page, Stock, Tax, Terms } from '../domain/adapter.js';
import { normalizeMpn } from '../domain/identity.js';
import { sameRequiredRequest } from './define.js';
import { pageFromIssues, runUsDecode, type UsExtractionContext } from './us/adapter-support.js';
import { collapsedVisibleText, findAll, resolveHttpUrl, type DomElement } from './us/html.js';
import { parseStructuredUsd, type UsdAmount } from './us/money.js';
import { collectJsonLdProducts, flattenOffers, isRecord, mapUsAvailability, mapUsCondition, nonBlank, parseJsonLdScripts, type JsonRecord } from './us/structured.js';
import { evaluatePriceValidUntil } from './us/validity.js';
/** US-online only: built on the us/ pipeline (USD, strict UTF-8, country US, no region). */
export interface UsPage extends UsExtractionContext { readonly storeName: string; readonly issues: Issue[] }
/** Every place the page states the fact; null = missing or unreadable there. All must be readable and agree. */
export type Seen<T> = readonly [T | null, ...(T | null)[]];
export interface ProductReading {
  title: string | null; brand: string | null; productId: Seen<string>; mpn: Seen<string>;
  /** At least two independent places on the page. */
  price: readonly [UsdAmount | null, UsdAmount | null, ...(UsdAmount | null)[]];
  currency: Seen<string>; stock: Seen<Stock>; condition: Seen<Condition>; terms: Terms; tax: Tax;
  /** The page text that proves a US store, or null. */
  usEvidence: string | null; attrs?: Readonly<Record<string, string>>;
}
export type ReadProduct = (page: UsPage) => ProductReading;
/** Visible text of the matching elements; null when there are none or they differ. */
export function shownText(page: UsPage, match: (el: DomElement) => boolean): string | null {
  const texts = [...new Set(findAll(page.document, match).map((el) => collapsedVisibleText(el)))];
  return texts.length === 1 && texts[0] ? texts[0] : null;
}
function jsonLdReferenceName(roots: readonly unknown[], id: string): string | null {
  const visit = (value: unknown, depth: number): string | null => {
    if (depth > 8) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }
    if (!isRecord(value)) return null;
    if (value['@id'] === id && typeof value['name'] === 'string') {
      return nonBlank(value['name'], 256);
    }
    for (const child of Object.values(value)) {
      const found = visit(child, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  for (const root of roots) {
    const found = visit(root, 0);
    if (found !== null) return found;
  }
  return null;
}
/** The one JSON-LD Product with its one Offer. Structural problems go to page.issues. */
export function jsonLdProduct(page: UsPage) {
  const add = (code: string, locator: string, detail: string): void => { page.issues.push({ code, severity: 'row', locator: `jsonld:${locator}`, detail }); };
  const roots = parseJsonLdScripts(page.inert, page.issues);
  const products = collectJsonLdProducts(roots);
  if (products.length !== 1) add('STRUCTURE_UNRECOGNIZED', 'Product', `expected one Product, found ${products.length}`);
  const product: JsonRecord = products[0] ?? {};
  const { offers, unsupported } = flattenOffers(product['offers']);
  if (unsupported || offers.length !== 1) add('NO_OFFER_JSONLD', 'Product.offers', 'exactly one plain Offer required');
  const offer: JsonRecord = offers[0] ?? {};
  const url = nonBlank(offer['url'], 2048);
  if (offer['url'] !== undefined && (url === null || resolveHttpUrl(url, page.capture.finalUrl) !== page.route.url)) add('PRODUCT_URL_MISMATCH', 'offers.url', 'Offer URL is not the reviewed route');
  const seller = offer['seller'] ?? null;
  const sellerName = seller === null
    ? null
    : isRecord(seller)
      ? nonBlank(seller['name'], 256) ?? (typeof seller['@id'] === 'string' ? jsonLdReferenceName(roots, seller['@id']) : null)
      : nonBlank(seller, 256);
  if (seller !== null && sellerName?.toLowerCase() !== page.storeName.toLowerCase()) add('SELLER_SEMANTICS_CHANGED', 'offers.seller', 'Offer seller is not the store itself');
  const validity = evaluatePriceValidUntil(offer['priceValidUntil'], page.capture, page.scope.timezone);
  if (validity !== 'valid') add(validity === 'expired' ? 'PRICE_EXPIRED' : 'PRICE_SEMANTICS_CHANGED', 'offers.priceValidUntil', `Offer validity is ${validity}`);
  const id = (v: unknown): string | null => nonBlank(typeof v === 'number' ? String(v) : v, 128);
  const brand = product['brand'];
  return {
    title: nonBlank(product['name']), brand: nonBlank(isRecord(brand) ? brand['name'] : brand, 128), sku: id(product['sku']), mpn: id(product['mpn']),
    price: parseStructuredUsd(offer['price']), currency: nonBlank(offer['priceCurrency'], 8),
    stock: mapUsAvailability(offer['availability']), condition: mapUsCondition(offer['itemCondition']),
  };
}
const NOT_NEW = /\b(refurbished|renewed|open[ -]?box|pre-owned|used)\b/i;
function assemble(page: UsPage, r: ProductReading): Page {
  const { route, issues } = page;
  const fail = (code: string, field: string, detail: string): void => { issues.push({ code, severity: 'row', locator: `reading:${field}`, detail }); };
  function one<T>(field: string, seen: readonly (T | null)[], id: (value: T) => string, missing: string, conflict = missing): T | null {
    const values = seen.filter((value): value is T => value !== null);
    if (values.length === 0 || values.length !== seen.length) fail(missing, field, `${field} is missing or unreadable`);
    else if (new Set(values.map(id)).size !== 1) fail(conflict, field, `${field} differs between places on the page`);
    else return values[0]!;
    return null;
  }
  const productId = one('productId', r.productId, String, 'PRODUCT_MISMATCH', 'IDENTITY_EVIDENCE_CONFLICT');
  const mpn = one('mpn', r.mpn, (v) => normalizeMpn(v), 'PRODUCT_MISMATCH', 'IDENTITY_EVIDENCE_CONFLICT');
  const price = one('price', r.price, (v) => v.minor, 'PRICE_INVALID', 'PRICE_CONFLICT');
  const currency = one('currency', r.currency, String, 'PRICE_SEMANTICS_CHANGED');
  const stock = one('stock', r.stock, String, 'AVAILABILITY_UNKNOWN');
  const condition = one('condition', r.condition, String, 'CONDITION_UNKNOWN');
  if (productId !== null && productId !== route.productId) fail('PRODUCT_MISMATCH', 'productId', 'not the reviewed product ID');
  if (mpn !== null && normalizeMpn(mpn) !== normalizeMpn(route.mpn)) fail('PRODUCT_MISMATCH', 'mpn', 'not the reviewed MPN');
  if (currency !== null && currency !== 'USD') fail('PRICE_SEMANTICS_CHANGED', 'currency', 'explicit USD required');
  if (stock === 'unknown') fail('AVAILABILITY_UNKNOWN', 'stock', 'recognized availability required');
  if ((condition !== null && condition !== 'new') || NOT_NEW.test(r.title ?? '')) fail('CONDITION_UNKNOWN', 'condition', 'explicit new condition required');
  if (r.terms !== 'regular') fail('PRICE_SEMANTICS_CHANGED', 'terms', 'price is not the regular price');
  if (r.title === null) fail('STRUCTURE_UNRECOGNIZED', 'title', 'product title is missing or ambiguous');
  if (r.usEvidence === null) fail('REGION_EVIDENCE_UNVERIFIED', 'usEvidence', 'page does not prove a US store');
  if (issues.length > 0 || r.title === null || price === null || stock === null || r.usEvidence === null) return pageFromIssues(issues, null);
  return pageFromIssues([], {
    itemKey: route.productId, listingKey: route.key, sellerKey: route.sellerKey, sellerName: page.storeName, url: route.url,
    title: r.title, ...(r.brand === null ? {} : { brand: r.brand }), mpn: route.mpn,
    attrs: { ...r.attrs, productId: route.productId, printedMpn: mpn ?? '', regionStatus: 'verified', regionBasis: r.usEvidence },
    condition: 'new', terms: 'regular', tax: r.tax, stock, price: price.decimal, currency: 'USD', shipping: null, regionEvidence: 'US-online', locator: 'product-page',
  });
}
/** Returns AdapterRecipe.make: a fresh adapter per call. */
export function productPage(o: {
  request: DailyRequiredRequest;
  moreRequests?: readonly DailyRequiredRequest[];
  storeName: string;
  read: ReadProduct;
}): (version: string) => Adapter {
  const requests = [o.request, ...(o.moreRequests ?? [])];
  const extract = (ctx: UsExtractionContext): Page => {
    const page: UsPage = { ...ctx, storeName: o.storeName, issues: [] };
    const reading = o.read(page);
    return page.issues.length > 0 ? pageFromIssues(page.issues, null) : assemble(page, reading);
  };
  return (version) => ({
    key: o.request.sellerKey,
    version,
    decode: (scope, capture) => runUsDecode(o.request, scope, capture, null, extract),
    decodeRequired: (scope, capture, required) => {
      if (requests.length === 1) return runUsDecode(o.request, scope, capture, required, extract);
      const route = requests.find((item) => sameRequiredRequest(item, required));
      if (!route) {
        return pageFromIssues(
          [{ code: 'PRODUCT_URL_MISMATCH', severity: 'scope', locator: 'required', detail: 'reviewed request does not match a reviewed product request' }],
          null,
        );
      }
      return runUsDecode(route, scope, capture, route, extract);
    },
  });
}
