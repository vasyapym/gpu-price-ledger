import type {
  Candidate,
  Capture,
  DailyRequiredRequest,
  Issue,
  Page,
  SourceScope,
} from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import {
  isReviewedUsProductUrl,
  type UsProductRoute,
} from '../../domain/us-routes.js';
import {
  loadUsDom,
  resolveHttpUrl,
  type DomDocument,
  type LoadedUsDom,
} from './html.js';
import type { InertDocument } from '../html-document.js';

export interface UsExtractionContext {
  route: UsProductRoute;
  scope: SourceScope;
  capture: Capture;
  inert: InertDocument;
  document: DomDocument;
  required: DailyRequiredRequest;
}

export type UsProductExtractor = (ctx: UsExtractionContext) => Page;

export function failPage(code: string, detail: string, locator = 'document', severity: 'scope' | 'row' = 'scope'): Page {
  return {
    rows: [],
    next: [],
    terminal: true,
    issues: [{ code, severity, locator, detail }],
  };
}

export function pageFromIssues(issues: Issue[], row: Candidate | null): Page {
  if (issues.length > 0 || !row) {
    return { rows: [], next: [], terminal: true, issues };
  }
  return { rows: [row], next: [], terminal: true, issues: [] };
}

export function reviewedRequiredFor(route: UsProductRoute): DailyRequiredRequest {
  return {
    key: route.key,
    url: route.url,
    origin: route.origin,
    productId: route.productId,
    mpn: route.mpn,
    boardSlug: route.boardSlug,
    configSlug: route.configSlug,
    sellerKey: route.sellerKey,
    requestContextId: route.requestContextId,
    purpose: 'product',
  };
}

function validateReviewedRequired(route: UsProductRoute, required: DailyRequiredRequest): string | null {
  if (!isReviewedUsProductUrl(route.sourceKey, required.url)) {
    return 'reviewed request URL is not the exact reviewed product route';
  }
  if (required.key !== route.key) return 'reviewed request key does not match reviewed product ID';
  if (required.url !== route.url) return 'reviewed request URL does not match exact product route';
  if (required.origin !== route.origin) return 'reviewed request origin does not match reviewed origin';
  if (required.productId !== route.productId) return 'reviewed request product ID does not match reviewed route';
  if (normalizeMpn(required.mpn) !== normalizeMpn(route.mpn)) {
    return 'reviewed request MPN differs from approved product MPN';
  }
  if (required.boardSlug !== route.boardSlug) return 'reviewed request board slug differs from approved board';
  if (required.configSlug !== route.configSlug) return 'reviewed request config slug differs from approved configuration';
  if (required.sellerKey !== route.sellerKey) return 'reviewed request seller key differs from approved seller';
  if (required.requestContextId !== route.requestContextId) {
    return 'reviewed request context differs from approved US context';
  }
  if (required.purpose !== 'product') return 'reviewed request purpose is not product';
  return null;
}

function validateScope(route: UsProductRoute, scope: SourceScope): string | null {
  if (scope.sourceKey !== route.sourceKey) return 'scope source key differs from reviewed source';
  if (scope.country !== 'US') return 'scope country is not reviewed US market';
  if (scope.region !== null) return 'reviewed US scope requires unlocalized region:null';
  return null;
}

function validateCapture(route: UsProductRoute, capture: Capture, required: DailyRequiredRequest): string | null {
  if (capture.status !== 200) return 'capture is not a direct HTTP 200 response';
  if (capture.requestKey !== required.key) return 'capture request key differs from reviewed request key';
  if (capture.url !== required.url || capture.finalUrl !== required.url) {
    return 'capture original/final URL differs from exact reviewed product route';
  }
  if (capture.url !== route.url || capture.finalUrl !== route.url) {
    return 'capture URL is not the exact reviewed product route';
  }
  return null;
}

function validateCanonicalRoute(
  route: UsProductRoute,
  capture: Capture,
  inert: InertDocument,
): string | null {
  if (inert.canonicalLinks.length === 0) return 'canonical link is missing';
  for (const href of inert.canonicalLinks) {
    const resolved = resolveHttpUrl(href, capture.finalUrl);
    if (resolved !== route.url) return 'canonical link disagrees with exact reviewed product route';
  }
  return null;
}

export function runUsDecode(
  route: UsProductRoute,
  scope: SourceScope,
  capture: Capture,
  requiredInput: DailyRequiredRequest | null,
  extract: UsProductExtractor,
): Page {
  const required = requiredInput ?? reviewedRequiredFor(route);
  const requiredError = validateReviewedRequired(route, required);
  if (requiredError) return failPage('PRODUCT_URL_MISMATCH', requiredError, 'required');
  const scopeError = validateScope(route, scope);
  if (scopeError) return failPage('REGION_MISMATCH', scopeError, 'scope');
  const captureError = validateCapture(route, capture, required);
  if (captureError) return failPage('PRODUCT_URL_MISMATCH', captureError, 'capture');

  const loaded = loadUsDom(capture.bytes);
  if (!loaded.ok) return failPage(loaded.code, loaded.detail);
  const value: LoadedUsDom = loaded.value;
  const canonicalError = validateCanonicalRoute(route, capture, value.inert);
  if (canonicalError) return failPage('PRODUCT_URL_MISMATCH', canonicalError, 'link[rel=canonical]');

  return extract({
    route,
    scope,
    capture,
    inert: value.inert,
    document: value.document,
    required,
  });
}
