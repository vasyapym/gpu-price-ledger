export type Stock = 'in_stock' | 'out' | 'preorder' | 'unknown';
export type Condition = 'new' | 'used' | 'refurbished' | 'unknown';
export type Terms = 'regular' | 'member' | 'coupon' | 'credit' | 'unknown';
export type Tax = 'included' | 'excluded' | 'unknown';

export interface SourceScope {
  sourceKey: string;
  country: string;
  region: string | null;
  locale: string;
  channel: string;
  assortment: string;
  boundaryVersion: number;
  timezone: string;
}

export interface RequestSpec {
  key: string;
  url: string;
  purpose: 'product' | 'index' | 'feed';
}

export interface Capture {
  requestKey: string;
  url: string;
  finalUrl: string;
  status: number;
  bytes: Uint8Array;
  fetchedAt: string;
  verifiedAt: string;
}

export interface Candidate {
  itemKey: string;
  listingKey: string;
  sellerKey: string;
  sellerName: string;
  url: string;
  title: string;
  brand?: string;
  mpn: string | null;
  attrs: Record<string, string>;
  condition: Condition;
  terms: Terms;
  tax: Tax;
  stock: Stock;
  price: string | null;
  currency: string | null;
  shipping: string | null;
  regionEvidence: string;
  sourceUpdatedAt?: string;
  locator: string;
}

export interface Issue {
  code: string;
  severity: 'row' | 'scope';
  locator?: string;
  detail: string;
}

export interface Page {
  rows: Candidate[];
  next: RequestSpec[];
  declaredTotal?: number;
  terminal: boolean;
  issues: Issue[];
}

export interface DailyRequiredRequest {
  key: string;
  url: string;
  origin: string;
  productId: string;
  mpn: string;
  boardSlug: string;
  configSlug: string;
  sellerKey: string;
  requestContextId: string;
  purpose: 'product' | 'index' | 'feed';
}

export interface Adapter {
  readonly key: string;
  readonly version: string;
  decode(scope: SourceScope, capture: Capture): Page;
  /** Strict live/daily decoders receive the authoritative reviewed request map. */
  decodeRequired?(
    scope: SourceScope,
    capture: Capture,
    required: DailyRequiredRequest,
  ): Page;
}
