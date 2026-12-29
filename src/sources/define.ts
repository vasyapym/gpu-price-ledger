import type { Adapter, DailyRequiredRequest } from '../domain/adapter.js';
import { normalizeMpn } from '../domain/identity.js';
import type { MarketKey } from '../markets.js';
import type { CaptureInspector } from './capture-inspect.js';
import type { RegionRule } from './region.js';

export interface SourcePolicy {
  readonly policyVersion: number;
  readonly rights: string;
}

export const ADR_0003_POLICY: SourcePolicy = Object.freeze({
  policyVersion: 1,
  rights: 'Owner policy ADR 0003: public-page parsing approved for this project',
});

export interface SourceItem {
  readonly mpn: string;
  readonly productId: string;
  readonly url: string;
}

export interface AdapterRecipe {
  readonly version: string;
  /** Adapter semantics of listing rows; covered by the contract through adapter.version. */
  readonly listingRows?: boolean;
  make(version: string): Adapter;
}

export interface SourceDefinition {
  readonly key: string;
  /** Raise on any contract change. */
  readonly release: number;
  /** Never part of the contract digest. */
  readonly status: 'active' | 'paused' | 'retired';
  readonly market: MarketKey;
  readonly storeName: string;
  readonly homepage: string;
  readonly trustClass: 'A' | 'B' | 'C';
  readonly policy: SourcePolicy;
  readonly assortment: string;
  readonly requestHeaders?: Readonly<Record<string, string>>;
  readonly legacyRequestContextId?: string;
  /** Primary reviewed product request; must match one item. Single-product sources use it as the only request. */
  readonly reviewedRequest?: DailyRequiredRequest;
  /** Public links must equal an item URL unless the source accepts its whole origin. */
  readonly publicLink?: 'origin';
  /** For sources without reviewedRequest: why this URL does not fit its product ID, or null. */
  readonly itemUrlProblem?: (item: Pick<SourceItem, 'productId' | 'url'>) => string | null;
  readonly items: readonly SourceItem[];
  readonly adapter: AdapterRecipe;
  readonly verifyRegion: RegionRule;
  readonly inspectCapture?: CaptureInspector;
}

export function derivedRequestContextId(d: Pick<SourceDefinition, 'key' | 'market'>): string {
  return `${d.key}-${d.market}-v1`;
}

function urlOrigin(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`SOURCE_DEFINITION: ${label} is not a valid URL`);
  }
  return parsed.origin;
}

export function defineSource(d: SourceDefinition): SourceDefinition {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(d.key)) {
    throw new Error(`SOURCE_DEFINITION: ${d.key} key must be a lowercase slug`);
  }
  if (!Number.isSafeInteger(d.release) || d.release < 1) {
    throw new Error(`SOURCE_DEFINITION: ${d.key} release must be a positive integer`);
  }
  let homepage: URL;
  try {
    homepage = new URL(d.homepage);
  } catch {
    throw new Error(`SOURCE_DEFINITION: ${d.key} homepage is not a valid URL`);
  }
  if (homepage.protocol !== 'https:') {
    throw new Error(`SOURCE_DEFINITION: ${d.key} homepage must use https`);
  }
  if (d.items.length === 0) {
    throw new Error(`SOURCE_DEFINITION: ${d.key} must declare at least one item`);
  }
  const homepageOrigin = homepage.origin;
  for (const item of d.items) {
    if (urlOrigin(item.url, `${d.key} item ${item.productId} URL`) !== homepageOrigin) {
      throw new Error(`SOURCE_DEFINITION: ${d.key} item ${item.productId} URL origin differs from homepage`);
    }
  }
  const r = d.reviewedRequest;
  if (r !== undefined) {
    const item = d.items.find(
      (candidate) => candidate.url === r.url && candidate.productId === r.productId && candidate.mpn === r.mpn,
    );
    if (
      item === undefined ||
      r.sellerKey !== d.key ||
      r.requestContextId !== (d.legacyRequestContextId ?? derivedRequestContextId(d))
    ) {
      throw new Error(`SOURCE_DEFINITION: ${d.key} reviewedRequest differs from the source`);
    }
  } else if (d.itemUrlProblem === undefined) {
    throw new Error(`SOURCE_DEFINITION: ${d.key} needs reviewedRequest or itemUrlProblem`);
  }
  if (d.legacyRequestContextId !== undefined && d.legacyRequestContextId === derivedRequestContextId(d)) {
    throw new Error(`SOURCE_DEFINITION: ${d.key} legacyRequestContextId equals the derived id`);
  }
  return Object.freeze(d);
}

export function sameRequiredRequest(a: DailyRequiredRequest, b: DailyRequiredRequest): boolean {
  return (
    a.key === b.key &&
    a.url === b.url &&
    a.origin === b.origin &&
    a.productId === b.productId &&
    normalizeMpn(a.mpn) === normalizeMpn(b.mpn) &&
    a.boardSlug === b.boardSlug &&
    a.configSlug === b.configSlug &&
    a.sellerKey === b.sellerKey &&
    a.requestContextId === b.requestContextId &&
    a.purpose === b.purpose
  );
}

export function productRequest(
  source: Pick<SourceDefinition, 'key' | 'market'>,
  item: SourceItem,
  board: { readonly boardSlug: string; readonly configSlug: string },
): DailyRequiredRequest {
  return Object.freeze({
    key: `product:${item.productId}`,
    url: item.url,
    origin: urlOrigin(item.url, `${source.key} request URL`),
    productId: item.productId,
    mpn: item.mpn,
    boardSlug: board.boardSlug,
    configSlug: board.configSlug,
    sellerKey: source.key,
    requestContextId: derivedRequestContextId(source),
    purpose: 'product' as const,
  });
}

export function itemOf(r: DailyRequiredRequest): SourceItem {
  return { mpn: r.mpn, productId: r.productId, url: r.url };
}
