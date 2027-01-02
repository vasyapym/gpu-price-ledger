import type { Capture, DailyRequiredRequest, Issue, Page, SourceScope } from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import type { Market } from '../../markets.js';
import { parse } from 'parse5';
import { resolveHttpUrl, type DomDocument } from '../us/html.js';
import { HtmlDocumentError, parseInertHtml, type InertDocument } from '../html-document.js';
import { pageFromIssues } from '../us/adapter-support.js';

export interface IntlExtractionContext {
  readonly route: DailyRequiredRequest;
  readonly scope: SourceScope;
  readonly capture: Capture;
  readonly inert: InertDocument;
  readonly document: DomDocument;
  readonly required: DailyRequiredRequest;
  readonly market: Market;
}

export type IntlProductExtractor = (ctx: IntlExtractionContext) => Page;

/** Inert loader for reviewed international pages: screens denial/challenge titles without rejecting a site's own member-login form. */
export function normalizeIntlBytes(bytes: Uint8Array): { bytes: Uint8Array; error?: string } {
  // UTF-8 is the normal path. A few reviewed Korean shop pages are EUC-KR; decode them and
  // rewrite only the charset declaration before inert parsing. Captured evidence keeps original bytes.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { bytes };
  } catch {
    // fall through to legacy charset handling
  }
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096)));
  if (!/charset\s*=\s*["']?(?:euc-kr|ks_c_5601-1987|cp949)/i.test(head)) {
    return { bytes, error: 'UNSUPPORTED_CHARSET' };
  }
  try {
    const text = new TextDecoder('euc-kr', { fatal: true }).decode(bytes)
      .replace(/(charset\s*=\s*["']?)(?:euc-kr|ks_c_5601-1987|cp949)/gi, '$1utf-8');
    return { bytes: new TextEncoder().encode(text) };
  } catch {
    return { bytes, error: 'UNSUPPORTED_CHARSET' };
  }
}

export function loadIntlDom(
  bytes: Uint8Array,
): { ok: true; value: { inert: InertDocument; document: DomDocument } } | { ok: false; code: string; detail: string } {
  let inert: InertDocument;
  try {
    const normalized = normalizeIntlBytes(bytes);
    if (normalized.error) return { ok: false, code: normalized.error, detail: 'HTML document has an unsupported charset' };
    inert = parseInertHtml(normalized.bytes);
  } catch (error) {
    const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
    return { ok: false, code, detail: 'HTML document could not be decoded inertly' };
  }
  const titleAndHeadings = `${inert.title} ${inert.headings.join(' ')}`.toLowerCase();
  if (inert.hasAccessDeniedTitle || /\b(forbidden|access denied)\b/i.test(titleAndHeadings)) {
    return { ok: false, code: 'WRONG_PAGE_CLASS', detail: 'page class is a denial/interstitial' };
  }
  if (/(captcha|подтвердите,?\s+что\s+вы\s+человек|verify you are human|robot check|access challenge)/i.test(titleAndHeadings)) {
    return { ok: false, code: 'HOST_CHALLENGE', detail: 'page class is a challenge or interstitial' };
  }
  try {
    const document = parse(inert.text, { scriptingEnabled: false });
    return { ok: true, value: { inert, document } };
  } catch {
    return { ok: false, code: 'INVALID_BODY', detail: 'HTML document could not be parsed inertly' };
  }
}

function failPage(code: string, detail: string, locator = 'document'): Page {
  return { rows: [], next: [], terminal: true, issues: [{ code, severity: 'scope', locator, detail }] };
}

function validateReviewedRequired(route: DailyRequiredRequest, required: DailyRequiredRequest): string | null {
  if (required.url !== route.url) return 'reviewed request URL is not the exact reviewed product route';
  if (required.key !== route.key) return 'reviewed request key does not match reviewed product ID';
  if (required.origin !== route.origin) return 'reviewed request origin does not match reviewed origin';
  if (required.productId !== route.productId) return 'reviewed request product ID does not match reviewed route';
  if (normalizeMpn(required.mpn) !== normalizeMpn(route.mpn)) return 'reviewed request MPN differs from approved product MPN';
  if (required.boardSlug !== route.boardSlug) return 'reviewed request board slug differs from approved board';
  if (required.configSlug !== route.configSlug) return 'reviewed request config slug differs from approved configuration';
  if (required.sellerKey !== route.sellerKey) return 'reviewed request seller key differs from approved seller';
  if (required.requestContextId !== route.requestContextId) return 'reviewed request context differs from approved context';
  if (required.purpose !== 'product') return 'reviewed request purpose is not product';
  return null;
}

function validateScope(route: DailyRequiredRequest, scope: SourceScope, market: Market): string | null {
  if (scope.sourceKey !== route.sellerKey) return 'scope source key differs from reviewed source';
  if (scope.country !== market.country) return `scope country is not ${market.country} market`;
  if (scope.region !== market.region) return 'scope region differs from reviewed market';
  return null;
}

function validateCapture(capture: Capture, required: DailyRequiredRequest): string | null {
  if (capture.status !== 200) return 'capture is not a direct HTTP 200 response';
  if (capture.requestKey !== required.key) return 'capture request key differs from reviewed request key';
  if (capture.url !== required.url || capture.finalUrl !== required.url) {
    return 'capture original/final URL differs from exact reviewed product route';
  }
  return null;
}

export function runIntlDecode(
  route: DailyRequiredRequest,
  scope: SourceScope,
  capture: Capture,
  requiredInput: DailyRequiredRequest | null,
  market: Market,
  extract: IntlProductExtractor,
): Page {
  const required = requiredInput ?? route;
  const requiredError = validateReviewedRequired(route, required);
  if (requiredError) return failPage('PRODUCT_URL_MISMATCH', requiredError, 'required');
  const scopeError = validateScope(route, scope, market);
  if (scopeError) return failPage('REGION_MISMATCH', scopeError, 'scope');
  const captureError = validateCapture(capture, required);
  if (captureError) return failPage('PRODUCT_URL_MISMATCH', captureError, 'capture');
  const loaded = loadIntlDom(capture.bytes);
  if (!loaded.ok) return failPage(loaded.code, loaded.detail);
  for (const href of loaded.value.inert.canonicalLinks) {
    const resolved = resolveHttpUrl(href, capture.finalUrl);
    if (resolved !== route.url) return failPage('PRODUCT_URL_MISMATCH', 'canonical link disagrees with exact reviewed product route', 'link[rel=canonical]');
  }
  return extract({
    route,
    scope,
    capture,
    inert: loaded.value.inert,
    document: loaded.value.document,
    required,
    market,
  });
}

export { pageFromIssues, failPage };
export type { Issue };
