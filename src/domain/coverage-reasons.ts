export interface Reason {
  code: string;
  label: string;
}

const LABELS: Record<string, string> = {
  PUBLISHED: 'Published',
  REVIEW_REQUIRED: 'Manual review required',
  HARD_GATE: 'Required validation failed',
  POLICY_DISABLED: 'Collection disabled by policy',
  HTTP_403: 'Access refused',
  HTTP_429: 'Rate limited',
  HTTP_NOT_FOUND: 'Required page not found',
  HTTP_TRANSIENT: 'Temporary HTTP failure',
  HTTP_408: 'Request timed out',
  HTTP_DENIED: 'Access denied',
  HTTP_STATUS: 'Unexpected HTTP status',
  DNS: 'Name resolution failed',
  CONNECT: 'Connection failed',
  TLS: 'Secure connection failed',
  TIMEOUT: 'Request timed out',
  RESET: 'Connection reset',
  ABORTED: 'Request aborted',
  WINDOW_CLOSED: 'Collection window closed',
  WINDOW_INSUFFICIENT: 'Insufficient time in window',
  ORIGIN_BLOCKED: 'Origin stopped',
  QUOTA_EXHAUSTED: 'Daily request quota exhausted',
  EVIDENCE_IO: 'Evidence storage failed',
  INTERRUPTED: 'Attempt interrupted',
  INTERNAL_ERROR: 'Internal collection failure',
  RETRY_INELIGIBLE: 'Retry not eligible',
  ALREADY_CAPTURED: 'Capture already recorded',
  ALREADY_PUBLISHED: 'Already published',
  PRE_OPEN: 'Window has not opened',
  CONFIG_DRIFT: 'Reviewed configuration differs',
  RELEASE_UNADMITTED: 'Source release not admitted',
  RELEASE_MISMATCH: 'Source release digest mismatch',
  RELEASE_AHEAD: 'Ledger has a newer source release',
  RELEASE_SUPERSEDED: 'Source release superseded',
  SOURCE_NOT_ACTIVE: 'Source is not active',
  RELEASE_SWITCH_NOT_PROSPECTIVE: 'Release switch must be prospective',
  ALREADY_ATTEMPTED: 'Slot already has an attempt',
  NOT_ENROLLED: 'Not enrolled',
  UNSAFE_REDIRECT: 'Unsafe redirect refused',
  INVALID_BODY: 'Invalid response body',
  TOO_LARGE: 'Response exceeded size limit',
  TRUNCATED_BODY: 'Response body was incomplete',
  UNSUPPORTED_MEDIA: 'Unsupported response media type',
  UNSUPPORTED_CHARSET: 'Unsupported response character set',
  BASELINE_REQUIRED: 'First live baseline needs review',
  NEW_COMPARABLE_BASELINE_REQUIRED: 'New comparable baseline needs review',
  PRICE_DRIFT_30: 'Price change needs review',
  REPLAY_REVIEW_REQUIRED: 'Replay needs manual review',
  REGION_EVIDENCE_UNVERIFIED: 'Region verification not commissioned',
  REGION_MISMATCH: 'Wrong market region',
  REGION_EVIDENCE_MISSING: 'Missing region evidence',
  STRUCTURE_UNRECOGNIZED: 'Unrecognized page structure',
  WRONG_PAGE_CLASS: 'Unexpected page type',
  HOST_CHALLENGE: 'Access challenge',
  PRODUCT_MISMATCH: 'Unexpected product',
  AMBIGUOUS_PRODUCT: 'Ambiguous product',
  AMBIGUOUS_OFFER: 'Ambiguous offer',
  JSONLD_PARSE_ERROR: 'Invalid structured product data',
  NEXT_DATA_PARSE_ERROR: 'Invalid structured product data',
  PRICE_SCHEMA_CHANGED: 'Price format changed',
  PRICE_SEMANTICS_CHANGED: 'Price meaning changed',
  PRICE_INVALID: 'Price invalid',
  PRICE_MISSING: 'Price missing',
  OUT_OF_STOCK_PRICE_UNREPRESENTABLE: 'Out-of-stock price cannot be represented',
  CONDITION_UNKNOWN: 'Condition not verified',
  CONDITION_UNVERIFIED: 'Condition not verified',
  AVAILABILITY_UNKNOWN: 'Availability not verified',
  AVAILABILITY_CONFLICT: 'Availability conflict',
  IDENTITY_EVIDENCE_CONFLICT: 'Conflicting identity evidence',
  IDENTITY_UNRESOLVED: 'Product identity not resolved',
  UNKNOWN_DISPATCH: 'Unknown dispatch outcome',
  UNKNOWN_DISPATCH_OUTCOME: 'Unknown dispatch outcome',
  SELLER_SEMANTICS_CHANGED: 'Seller meaning changed',
  PRODUCT_URL_MISMATCH: 'Product link mismatch',
  TITLE_MISSING: 'Product title missing',
  MPN_MISSING: 'Missing manufacturer part number',
  MPN_MISMATCH: 'Inconsistent manufacturer part number',
  MISSING_REQUEST: 'Required page missing',
  NO_ROWS: 'No product row decoded',
  UNEXPECTED_ROW_COUNT: 'Unexpected row count',
  BOUNDARY_MISMATCH: 'Capture boundary mismatch',
  UNEXPECTED_TRAVERSAL: 'Unexpected traversal request',
  IDENTITY_BINDING_CONFLICT: 'Identity binding conflict',
  LISTING_KEY_REUSED: 'Listing key reused',
  DUPLICATE_LISTING: 'Duplicate listing',
  CURRENCY_MISSING: 'Currency missing',
  CURRENCY_UNKNOWN: 'Currency not recognized',
  INVALID_PRICE: 'Price invalid',
  ID_MISSING: 'Product ID missing',
  NO_NEXT_DATA: 'Structured product data missing',
  NO_OFFER_JSONLD: 'Structured offer missing',
  NO_PRODUCT_BASE: 'Product data missing',
  NO_PRODUCT_JSONLD: 'Structured product data missing',
  SKU_MISSING: 'SKU missing',
  DRIFT_GATE_NOT_READY: 'Automated drift gate not ready',
  REVIEW_BUILD_CHANGED: 'Reviewed build changed',
  INTEGRITY_ERROR: 'Ledger integrity issue',
  UNSAFE_RESPONSE: 'Unsafe response refused',
  INTERRUPTED_AFTER_CAPTURE: 'Attempt interrupted after capture',
  HTTP_500: 'Temporary HTTP failure',
  HTTP_502: 'Temporary HTTP failure',
  HTTP_503: 'Temporary HTTP failure',
  HTTP_504: 'Temporary HTTP failure',
  OTHER: 'Other recorded reason',
};

const KNOWN = new Map(Object.entries(LABELS));
const ORDER = new Map([...KNOWN.keys()].map((code, index) => [code, index]));
const MAX_REASONS = 8;

export function reasonFromCode(value: unknown): Reason | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return { code: 'OTHER', label: 'Other recorded reason' };
  const label = KNOWN.get(value);
  return label === undefined ? { code: 'OTHER', label: 'Other recorded reason' } : { code: value, label };
}

export function reasonsFromValues(value: unknown, max = MAX_REASONS): Reason[] {
  const values = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const unique = new Map<string, Reason>();
  for (const item of values) {
    const reason = reasonFromCode(item);
    if (!reason || unique.has(reason.code)) continue;
    unique.set(reason.code, reason);
  }
  const sorted = [...unique.values()].sort((a, b) => {
    const ai = ORDER.get(a.code) ?? Number.MAX_SAFE_INTEGER;
    const bi = ORDER.get(b.code) ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
  return sorted.slice(0, Math.max(0, max));
}

export function reasonMap(): ReadonlyMap<string, string> {
  return KNOWN;
}
