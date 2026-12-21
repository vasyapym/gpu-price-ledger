import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { catalogFixtureSchema, watchlistSchema, type CatalogFixture, type WatchlistSourceFixture } from '../contracts.js';
import type { Adapter, RequestSpec, SourceScope } from './adapter.js';
import { normalizeMpn } from './identity.js';
import { StrictCitilinkDailyAdapter } from '../sources/citilink/daily-adapter.js';
import { StrictKnsDailyAdapter } from '../sources/kns/daily-adapter.js';
import { StrictRegardDailyAdapter } from '../sources/regard/daily-adapter.js';
import { KNS_ORIGIN, KNS_REQUIRED, KNS_URL } from './kns-routes.js';
import { BeachAudioAdapter } from '../sources/beachaudio/adapter.js';
import { HsslAdapter } from '../sources/hssl/adapter.js';
import { StaplesAdapter } from '../sources/staples/adapter.js';
import { AsusEshopUsAdapter } from '../sources/asus-eshop-us/adapter.js';
import { US_PRODUCT_ROUTES, US_SOURCE_KEYS, type UsProductRoute } from './us-routes.js';

/** RF descriptor source keys (kept as the legacy exported constant). */
export const REVIEWED_SOURCE_KEYS = ['regard', 'citilink'] as const;
export const KNS_SOURCE_KEYS = ['kns'] as const;
export const ALL_REVIEWED_SOURCE_KEYS = [
  'regard',
  'citilink',
  'beachaudio',
  'hssl',
  'staples',
  'asus-eshop-us',
  'kns',
] as const;
export type ReviewedSourceKey = (typeof ALL_REVIEWED_SOURCE_KEYS)[number];

export const REVIEWED_MARKET_KEYS = ['ru-moscow', 'us-online'] as const;
export type ReviewedMarketKey = (typeof REVIEWED_MARKET_KEYS)[number];
export const DEFAULT_REVIEWED_MARKET_KEY: ReviewedMarketKey = 'ru-moscow';

export const REVIEWED_DEPLOYMENT_KEYS = ['ru-moscow', 'us-online', 'ru-moscow-r5'] as const;
export type ReviewedDeploymentKey = (typeof REVIEWED_DEPLOYMENT_KEYS)[number];
export type ReviewedDeploymentRole = 'original' | 'supplement';

/** Original market deployments by market key; no us-online-r5 supplement exists. */
export const ORIGINAL_DEPLOYMENT_BY_MARKET: Readonly<Record<ReviewedMarketKey, ReviewedDeploymentKey>> = {
  'ru-moscow': 'ru-moscow',
  'us-online': 'us-online',
};

/** Active contributors per market; supplement activation is a reviewed constant edit, not runtime env. */
export const ACTIVE_MARKET_CONTRIBUTORS: Readonly<Record<ReviewedMarketKey, readonly ReviewedDeploymentKey[]>> = {
  'ru-moscow': ['ru-moscow'],
  'us-online': ['us-online'],
};

/** Reviewed public contributor set derived from active contributors; originals only until activation. */
export const PUBLIC_CONTRIBUTING_DEPLOYMENTS: readonly ReviewedDeploymentKey[] = [
  ...REVIEWED_MARKET_KEYS,
]
  .reverse()
  .flatMap((marketKey) => ACTIVE_MARKET_CONTRIBUTORS[marketKey]);

export function isPublicContributingDeployment(deploymentKey: ReviewedDeploymentKey): boolean {
  return PUBLIC_CONTRIBUTING_DEPLOYMENTS.includes(deploymentKey);
}

/** Safety counters roll over on the Moscow civil date regardless of an enrollment's zone. */
export const REVIEWED_SAFETY_CALENDAR_TIMEZONE = 'Europe/Moscow';

export const REVIEWED_SELLER_KEYS: Record<(typeof REVIEWED_SOURCE_KEYS)[number], string> = {
  regard: 'regard',
  citilink: 'citilink',
};

export const KNS_SELLER_KEYS: Record<(typeof KNS_SOURCE_KEYS)[number], string> = {
  kns: 'kns',
};

export const US_SELLER_KEYS: Record<(typeof US_SOURCE_KEYS)[number], string> = {
  beachaudio: 'beachaudio',
  hssl: 'hssl',
  staples: 'staples',
  'asus-eshop-us': 'asus-eshop-us',
};

export type SafetyPolicy = {
  version: string;
  minSpacingMs: number;
  maxReservationsPerMoscowDate: number;
  maxDispatchesPerKey: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  scopeTimeoutMs: number;
  endMarginMs: number;
};

export type ReviewedPolicy = {
  version: number;
  rights: string;
  trustClass: 'A' | 'B' | 'C';
  safety: SafetyPolicy;
};

export type ReviewedRequiredRequest = RequestSpec & {
  productId: string;
  mpn: string;
  boardSlug: string;
  configSlug: string;
  sellerKey: string;
  requestContextId: string;
  origin: string;
};

export type ReviewedBoundary = {
  format: 1 | 2;
  marketKey: string;
  scope: SourceScope;
  sourceHomepage: string;
  expectedRequests: ReviewedRequiredRequest[];
  contextDigest: string;
  comparisonDigest: string;
  policy: ReviewedPolicy;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  catalogDigest: string;
  acquisitionContractDigest?: string;
  interpretationContractDigest?: string;
};

export type DailyManifest = {
  format: 1 | 2;
  boundaryDigest: string;
  expectedRequests: ReviewedRequiredRequest[];
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  policy: ReviewedPolicy;
  contextDigest: string;
  timezone: string;
  opensAt: string;
  closesAt: string;
  retryOfRunId: string | null;
  acquisitionContractDigest?: string;
  interpretationContractDigest?: string;
};

export const REVIEWED_RULES_VERSION = '2';
export const REVIEWED_CATALOG_VERSION = '1';
export const US_CATALOG_VERSION = 'us-1';
export const US_RULES_VERSION = 'us-1';
export const ACQUISITION_POLICY_VERSION = 'daily-safety-v2';
/** True means the worker code is implemented; it does NOT certify source semantics or commissioning. */
export const LIVE_WORKER_IMPLEMENTED = true;
/** Backwards-compatible alias for callers that still read the old readiness constant. */
export const ACQUISITION_READY = LIVE_WORKER_IMPLEMENTED;

/**
 * Concrete conservative safety settings pinned into every reviewed boundary.
 * The worker is one-shot and sequential; quotas are per exact origin per Moscow date.
 */
export const REVIEWED_SAFETY_POLICY: SafetyPolicy = {
  version: ACQUISITION_POLICY_VERSION,
  minSpacingMs: 1200,
  maxReservationsPerMoscowDate: 6,
  maxDispatchesPerKey: 2,
  requestTimeoutMs: 20000,
  maxResponseBytes: 4_194_304,
  scopeTimeoutMs: 180000,
  endMarginMs: 15000,
};

export const REVIEWED_REQUEST_CONTEXT: Record<
  (typeof REVIEWED_SOURCE_KEYS)[number],
  { id: string; sourceKey: string; headers: Record<string, string> }
> = {
  regard: { id: 'regard-moscow-v1', sourceKey: 'regard', headers: {} },
  citilink: { id: 'citilink-msk_cl-v1', sourceKey: 'citilink', headers: { Cookie: '_space=msk_cl' } },
};

export const KNS_REQUEST_CONTEXT: Record<
  (typeof KNS_SOURCE_KEYS)[number],
  { id: string; sourceKey: string; headers: Record<string, string> }
> = {
  kns: { id: 'kns-ru-moscow-v1', sourceKey: 'kns', headers: {} },
};

export const US_REQUEST_CONTEXT_HEADERS: Readonly<Record<string, string>> = {
  'Accept-Language': 'en-US,en;q=0.9',
};

export const US_REQUEST_CONTEXT: Record<
  (typeof US_SOURCE_KEYS)[number],
  { id: string; sourceKey: string; headers: Record<string, string> }
> = {
  beachaudio: { id: 'beachaudio-us-online-v1', sourceKey: 'beachaudio', headers: { ...US_REQUEST_CONTEXT_HEADERS } },
  hssl: { id: 'hssl-us-online-v1', sourceKey: 'hssl', headers: { ...US_REQUEST_CONTEXT_HEADERS } },
  staples: { id: 'staples-us-online-v1', sourceKey: 'staples', headers: { ...US_REQUEST_CONTEXT_HEADERS } },
  'asus-eshop-us': {
    id: 'asus-eshop-us-us-online-v1',
    sourceKey: 'asus-eshop-us',
    headers: { ...US_REQUEST_CONTEXT_HEADERS },
  },
};

export const REVIEWED_ADAPTER_BUILDS: Record<(typeof REVIEWED_SOURCE_KEYS)[number], string> = {
  regard: 'regard@2.0.0',
  citilink: 'citilink@2.0.0',
};

export const KNS_ADAPTER_BUILDS: Record<(typeof KNS_SOURCE_KEYS)[number], string> = {
  kns: 'kns@1.0.0',
};

export const US_ADAPTER_BUILDS: Record<(typeof US_SOURCE_KEYS)[number], string> = {
  beachaudio: 'beachaudio@1.0.0',
  hssl: 'hssl@1.0.0',
  staples: 'staples@1.0.0',
  'asus-eshop-us': 'asus-eshop-us@1.0.0',
};

export function validateSafetyPolicy(policy: SafetyPolicy): void {
  const ints = [
    policy.minSpacingMs,
    policy.maxReservationsPerMoscowDate,
    policy.maxDispatchesPerKey,
    policy.requestTimeoutMs,
    policy.maxResponseBytes,
    policy.scopeTimeoutMs,
    policy.endMarginMs,
  ];
  if (typeof policy.version !== 'string' || policy.version.trim().length === 0) {
    throw new Error('safety policy version is required');
  }
  if (!ints.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('safety policy values must be bounded non-negative integers');
  }
  if (
    policy.minSpacingMs <= 0 ||
    policy.maxReservationsPerMoscowDate <= 0 ||
    policy.maxDispatchesPerKey <= 0 ||
    policy.requestTimeoutMs <= 0 ||
    policy.maxResponseBytes <= 0 ||
    policy.scopeTimeoutMs <= 0 ||
    policy.endMarginMs < 0 ||
    policy.scopeTimeoutMs < policy.requestTimeoutMs ||
    policy.maxReservationsPerMoscowDate < policy.maxDispatchesPerKey
  ) {
    throw new Error('safety policy limits must be positive and internally consistent');
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical JSON rejects non-finite numbers');
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'undefined') throw new Error('canonical JSON rejects undefined');
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: string[] = [];
    for (const key of keys) {
      const item = record[key];
      if (item === undefined) throw new Error(`canonical JSON rejects undefined key ${key}`);
      entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${entries.join(',')}}`;
  }
  throw new Error(`canonical JSON rejects ${typeof value}`);
}

export function digestValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function urlOrigin(url: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}: invalid URL`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${label}: HTTPS origin required`);
  if (parsed.username || parsed.password) throw new Error(`${label}: credentials are not allowed in URLs`);
  if (parsed.hash) throw new Error(`${label}: fragment is not allowed in URLs`);
  if (parsed.search) throw new Error(`${label}: query is not allowed in reviewed URLs`);
  if (
    url !== `${parsed.origin}${parsed.pathname}` &&
    !(parsed.pathname === '/' && url === parsed.origin)
  ) {
    throw new Error(`${label}: URL is not canonical`);
  }
  return parsed.origin;
}

function assertUnique(values: string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

type CatalogBoard = CatalogFixture['boards'][number];
type CatalogWatchlistItem = WatchlistSourceFixture['items'][number];

export interface CatalogProjection {
  version: string;
  families: Array<{ slug: string; vendor: string; model: string }>;
  configs: Array<{
    slug: string;
    familySlug: string;
    vramMiB: number;
    memoryType: string;
    form: 'desktop' | 'mobile';
  }>;
  boards: Array<{
    slug: string;
    configSlug: string;
    brand: string;
    variant: string;
    revision: string;
    identifiers: Array<{ kind: 'mpn' | 'gtin' | 'sku'; namespace: string; value: string }>;
  }>;
}

export function normalizeCatalog(catalog: CatalogFixture): CatalogProjection {
  const families = [...catalog.families]
    .map((row) => ({ slug: row.slug, vendor: row.vendor, model: row.model }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const configs = [...catalog.configs]
    .map((row) => ({
      slug: row.slug,
      familySlug: row.familySlug,
      vramMiB: row.vramMiB,
      memoryType: row.memoryType,
      form: row.form,
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const boards = [...catalog.boards]
    .map((row) => ({
      slug: row.slug,
      configSlug: row.configSlug,
      brand: row.brand,
      variant: row.variant,
      revision: row.revision,
      identifiers: [...row.identifiers]
        .map((identifier) => ({
          kind: identifier.kind,
          namespace: identifier.namespace,
          value: identifier.kind === 'mpn' ? normalizeMpn(identifier.value) : identifier.value,
        }))
        .sort((a, b) => {
          const left = `${a.kind}:${a.namespace}:${a.value}`;
          const right = `${b.kind}:${b.namespace}:${b.value}`;
          return left < right ? -1 : left > right ? 1 : 0;
        }),
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { version: catalog.version, families, configs, boards };
}

export interface NormalizedSourceConfig {
  key: ReviewedSourceKey;
  sourceKey: string;
  storeName: string;
  homepage: string;
  enabled: boolean;
  policyVersion: number;
  rights: string;
  trustClass: 'A' | 'B' | 'C';
  locale: string;
  channel: string;
  assortment: string;
  boundaryVersion: number;
  region: string | null;
  requestContextId: string;
  sellerKey: string;
  items: Array<{
    key: string;
    productId: string;
    mpn: string;
    url: string;
    origin: string;
    boardSlug: string;
    configSlug: string;
  }>;
}

export interface ReviewedConfig {
  marketKey: ReviewedMarketKey;
  deploymentKey: ReviewedDeploymentKey;
  descriptor: ReviewedDeploymentDescriptor;
  catalog: CatalogFixture;
  catalogProjection: CatalogProjection;
  catalogDigest: string;
  semanticConfigDigest: string;
  watchlistVersion: string;
  market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  currency: string;
  locale: string;
  channel: string;
  rulesVersion: string;
  catalogVersion: string;
  adapterBuilds: Readonly<Record<string, string>>;
  sourceKeys: readonly ReviewedSourceKey[];
  sources: Record<string, NormalizedSourceConfig>;
  safetyPolicy: SafetyPolicy;
  provisionDigest: string;
  boundary(sourceKey: string): { boundary: ReviewedBoundary; boundaryDigest: string };
  pins: { catalogDigest: string; semanticConfigDigest: string; boundaryDigests: Readonly<Record<string, string>> };
}

/**
 * Checked-in reviewed semantic pins. Regenerate only through deliberate review of the fixture
 * config files plus this module; a runtime file cannot certify itself by recomputing both sides.
 */
export const REVIEWED_PINS = {
  catalogDigest: '42c989e4ffe1b9bed6fd64122c26b280b16a97ae3055a2258d96c73e295b8378',
  semanticConfigDigest: '0e0a55ba4bf9ffb64baaac6ec7fa10e2442985439a9d372618538fb0ceb06ce7',
  boundaryDigests: {
    regard: '1a3b696d5259ee8752ca14cb3f666ade86d4b0fb4511f29570482bddfb89501a',
    citilink: '861cdbde91dc63e839d422d80890b97c0c08320bab7f1f839b7360d6caa922cc',
  },
} as const;

/**
 * Authoritative reviewed US descriptor pins (four-source matrix, round 4). These digests were
 * computed from the reviewed US fixture pair and are enforced at load; the live US ledger
 * 547a0244-9aea-41e5-94f7-fa23bbbeb5ee was bound on 2026-12-20 before this literal freeze and
 * the binding was ratified post-hoc by the round-4 Creative close without changing any digest.
 */
export const US_REVIEWED_PINS = {
  catalogDigest: 'e7f5c48f61ca49c993f70bdd13a5cd38ba29070b343a9cd090394faa2699e9f6',
  semanticConfigDigest: 'baa9db3750124bd8fe10604f35edf41daec3ef83d76ed5cd06376bcda437e550',
  boundaryDigests: {
    beachaudio: 'c8edb2368b31ca660a7061a6772458eb6e936eecc0ed7d0dd8b61a008451a180',
    hssl: 'cdb4762c67ef829b5798bad4eaa75b72e7c3b685dfb2dd590b6d95b100c2aa6f',
    staples: '4badf53a064ccf67a20a91e465e538adb9e6f1cbdf6928976580fcb06ae5b932',
    'asus-eshop-us': 'f539470795a34489c2525276617fbb23159282227fbe40c95c9a41f4b656793a',
  },
  provisionDigest: '7ad63e5dd652a0697a92419ed0876f4b759d90df46019c61eb27635cbd9f43b7',
} as const;

/**
 * Authoritative reviewed pins for the supplemental Moscow acquisition deployment ru-moscow-r5
 * (one board/one route/one source). Derived offline from the standalone literal fixture pair.
 */
export const RU_R5_REVIEWED_PINS = {
  catalogDigest: '77ac392f4124773dea93c831e7954368b38c5f2017df8b3b9e50e044e9f8f28d',
  semanticConfigDigest: '316120f43b6c790f376f0702fc8839d9f18cd8b61d41c217d823a7ace135e994',
  boundaryDigests: {
    kns: '4fd01a5d513a61e14aae1f7892887b863a48bdb07a9f80ea5678708c377b0745',
  },
  provisionDigest: 'd818d0c077f616157f3965196779448b0aac1871cd9f4b376c16a69312f48619',
} as const;

export interface ReviewedDescriptorPins {
  catalogDigest: string;
  semanticConfigDigest: string;
  boundaryDigests: Readonly<Record<string, string>>;
  provisionDigest: string;
}

export interface ReviewedDeploymentDescriptor {
  deploymentKey: ReviewedDeploymentKey;
  role: ReviewedDeploymentRole;
  marketKey: ReviewedMarketKey;
  watchlistPath: string;
  catalogPath: string;
  watchlistVersion: string;
  catalogVersion: string;
  rulesVersion: string;
  currency: string;
  locale: string;
  channel: string;
  market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  sourceKeys: readonly ReviewedSourceKey[];
  sellerKeys: Readonly<Record<string, string>>;
  origins: Readonly<Record<string, string>>;
  policyVersion: number;
  boundaryVersion: number;
  requestContexts: Readonly<Record<string, { id: string; sourceKey: string; headers: Record<string, string> }>>;
  adapterBuilds: Readonly<Record<string, string>>;
  liveLanguageHeader: string;
  pins: ReviewedDescriptorPins;
  validateCatalogShape(catalog: CatalogFixture): void;
  mapSourceItems(input: {
    sourceKey: ReviewedSourceKey;
    source: WatchlistSourceFixture;
    catalog: CatalogFixture;
    homepageOrigin: string;
    globalMpnBoards: Map<string, CatalogBoard>;
  }): Array<{
    item: CatalogWatchlistItem;
    board: CatalogBoard;
  }>;
  createAdapter(build: string): Adapter | null;
  validateRegionEvidence(
    regionEvidence: string,
    attrs: Record<string, string>,
    scopeRegion: string | null,
  ): { ok: true; region: string | null } | { ok: false; code: 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH' };
}

function rfCreateAdapter(build: string): Adapter | null {
  if (build === REVIEWED_ADAPTER_BUILDS.regard) return new StrictRegardDailyAdapter('2.0.0');
  if (build === REVIEWED_ADAPTER_BUILDS.citilink) return new StrictCitilinkDailyAdapter('2.0.0');
  return null;
}

function knsCreateAdapter(build: string): Adapter | null {
  if (build === KNS_ADAPTER_BUILDS.kns) return new StrictKnsDailyAdapter('1.0.0');
  return null;
}

function usCreateAdapter(build: string): Adapter | null {
  if (build === US_ADAPTER_BUILDS.beachaudio) return new BeachAudioAdapter('1.0.0');
  if (build === US_ADAPTER_BUILDS.hssl) return new HsslAdapter('1.0.0');
  if (build === US_ADAPTER_BUILDS.staples) return new StaplesAdapter('1.0.0');
  if (build === US_ADAPTER_BUILDS['asus-eshop-us']) return new AsusEshopUsAdapter('1.0.0');
  return null;
}

const RF_DESCRIPTOR: ReviewedDeploymentDescriptor = {
  deploymentKey: 'ru-moscow',
  role: 'original',
  marketKey: 'ru-moscow',
  watchlistPath: 'fixtures/watchlist-v1.json',
  catalogPath: 'fixtures/catalog/watchlist-v1.json',
  watchlistVersion: '1',
  catalogVersion: REVIEWED_CATALOG_VERSION,
  rulesVersion: REVIEWED_RULES_VERSION,
  currency: 'RUB',
  locale: 'ru-RU',
  channel: 'web',
  market: {
    key: 'ru-moscow',
    country: 'RU',
    region: 'Москва',
    displayName: 'Москва',
    tz: 'Europe/Moscow',
  },
  sourceKeys: REVIEWED_SOURCE_KEYS,
  sellerKeys: REVIEWED_SELLER_KEYS,
  origins: {
    regard: 'https://www.regard.ru',
    citilink: 'https://www.citilink.ru',
  },
  policyVersion: 1,
  boundaryVersion: 1,
  requestContexts: REVIEWED_REQUEST_CONTEXT,
  adapterBuilds: REVIEWED_ADAPTER_BUILDS,
  liveLanguageHeader: 'ru-RU,ru;q=0.9',
  pins: {
    ...REVIEWED_PINS,
    provisionDigest: '227b75fa58608c9e09fc638120159e130645c990c8cc5cc5cf4d95211322e932',
  },
  validateCatalogShape(catalog) {
    if (catalog.boards.length !== 3 || catalog.families.length !== 3 || catalog.configs.length !== 3) {
      throw new Error('CONFIG_DRIFT: reviewed catalog must contain the three approved boards');
    }
  },
  mapSourceItems({ sourceKey, source, catalog, homepageOrigin, globalMpnBoards }) {
    if (source.items.length !== catalog.boards.length) {
      throw new Error(`CONFIG_DRIFT: source ${sourceKey} must cover every reviewed board`);
    }
    const items: Array<{
      item: WatchlistSourceFixture['items'][number];
      board: CatalogFixture['boards'][number];
    }> = [];
    for (const board of catalog.boards) {
      const mpnId = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
      if (!mpnId) throw new Error(`CONFIG_DRIFT: board ${board.slug} missing global MPN`);
      const normalizedMpn = normalizeMpn(mpnId.value);
      const item = source.items.find((candidate) => normalizeMpn(candidate.mpn) === normalizedMpn);
      if (!item) throw new Error(`CONFIG_DRIFT: source ${sourceKey} missing reviewed product ${board.slug}`);
      const mappedBoard = globalMpnBoards.get(normalizedMpn);
      if (!mappedBoard || mappedBoard.slug !== board.slug) {
        throw new Error(`CONFIG_DRIFT: MPN mapping mismatch for ${sourceKey}`);
      }
      const origin = urlOrigin(item.url, `${sourceKey} ${item.productId}`);
      if (origin !== homepageOrigin) {
        throw new Error(`CONFIG_DRIFT: product URL origin mismatch for ${sourceKey}`);
      }
      const pathname = new URL(item.url).pathname;
      if (sourceKey === 'regard') {
        if (!pathname.startsWith(`/product/${item.productId}/`)) {
          throw new Error('CONFIG_DRIFT: Regard URL product ID mismatch');
        }
      } else if (!pathname.startsWith('/product/') || !pathname.endsWith(`-${item.productId}/`)) {
        throw new Error('CONFIG_DRIFT: Citilink URL product ID mismatch');
      }
      items.push({ item, board });
    }
    return items;
  },
  createAdapter: rfCreateAdapter,
  validateRegionEvidence(regionEvidence, attrs, scopeRegion) {
    if (regionEvidence === scopeRegion) return { ok: true, region: scopeRegion };
    return attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED'
      ? { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' }
      : { ok: false, code: 'REGION_MISMATCH' };
  },
};

const US_ROUTES_BY_SOURCE = US_SOURCE_KEYS.map((sourceKey) => ({
  sourceKey,
  route: US_PRODUCT_ROUTES[sourceKey],
}));

const US_ROUTE_MAP = new Map<string, UsProductRoute>(US_ROUTES_BY_SOURCE.map((entry) => [entry.sourceKey, entry.route]));

const US_DESCRIPTOR: ReviewedDeploymentDescriptor = {
  deploymentKey: 'us-online',
  role: 'original',
  marketKey: 'us-online',
  watchlistPath: 'fixtures/watchlist-us-v1.json',
  catalogPath: 'fixtures/catalog/watchlist-us-v1.json',
  watchlistVersion: 'us-1',
  catalogVersion: US_CATALOG_VERSION,
  rulesVersion: US_RULES_VERSION,
  currency: 'USD',
  locale: 'en-US',
  channel: 'web',
  market: {
    key: 'us-online',
    country: 'US',
    region: null,
    displayName: 'United States',
    tz: 'America/New_York',
  },
  sourceKeys: US_SOURCE_KEYS,
  sellerKeys: US_SELLER_KEYS,
  origins: Object.fromEntries(US_SOURCE_KEYS.map((sourceKey) => [sourceKey, US_PRODUCT_ROUTES[sourceKey].origin])),
  policyVersion: 1,
  boundaryVersion: 1,
  requestContexts: US_REQUEST_CONTEXT,
  adapterBuilds: US_ADAPTER_BUILDS,
  liveLanguageHeader: 'en-US,en;q=0.9',
  pins: US_REVIEWED_PINS,
  validateCatalogShape(catalog) {
    // Admission §2.1 slugs mechanically aligned with the existing RF convention:
    // family rtx-5060-ti -> nvidia-geforce-rtx-5060-ti; config rtx-5060-ti-16gb ->
    // rtx-5060-ti-16gb-gddr7-desktop; the new 5060 family/config use the same scheme.
    const expectedFamilies = [
      { slug: 'nvidia-geforce-rtx-5060', vendor: 'NVIDIA', model: 'GeForce RTX 5060' },
      { slug: 'nvidia-geforce-rtx-5060-ti', vendor: 'NVIDIA', model: 'GeForce RTX 5060 Ti' },
    ] as const;
    const expectedConfigs = [
      {
        slug: 'rtx-5060-8gb-gddr7-desktop',
        familySlug: 'nvidia-geforce-rtx-5060',
        vramMiB: 8192,
        memoryType: 'GDDR7',
        form: 'desktop',
      },
      {
        slug: 'rtx-5060-ti-16gb-gddr7-desktop',
        familySlug: 'nvidia-geforce-rtx-5060-ti',
        vramMiB: 16384,
        memoryType: 'GDDR7',
        form: 'desktop',
      },
    ] as const;
    const expectedBoards = [
      {
        slug: 'pny-rtx-5060-8gb-oc-dual-fan',
        configSlug: 'rtx-5060-8gb-gddr7-desktop',
        brand: 'PNY',
        variant: 'OC Dual Fan',
        revision: '',
        identifiers: [{ kind: 'mpn', namespace: 'global', value: 'VCG50608DFXPB1-O' }],
      },
      {
        slug: 'asus-prime-rtx-5060-8gb-oc',
        configSlug: 'rtx-5060-8gb-gddr7-desktop',
        brand: 'ASUS',
        variant: 'PRIME OC Edition',
        revision: '',
        identifiers: [
          { kind: 'mpn', namespace: 'global', value: 'PRIME-RTX5060-O8G' },
          { kind: 'sku', namespace: 'asus-us-part-number', value: '90YV0N10-MVAA00' },
        ],
      },
      {
        slug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
        configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
        brand: 'MSI',
        variant: 'VENTUS 2X OC BLACK PLUS',
        revision: '',
        identifiers: [
          { kind: 'mpn', namespace: 'global', value: 'G506T-16V2CBP' },
          { kind: 'gtin', namespace: 'upc-a', value: '824142445044' },
        ],
      },
    ] as const;
    if (JSON.stringify(catalog.families) !== JSON.stringify(expectedFamilies)) {
      throw new Error('CONFIG_DRIFT: reviewed US catalog families differ from the approved set/order');
    }
    if (JSON.stringify(catalog.configs) !== JSON.stringify(expectedConfigs)) {
      throw new Error('CONFIG_DRIFT: reviewed US catalog configurations differ from the approved set/order');
    }
    const normalizedBoard = (board: {
      slug: string;
      configSlug: string;
      brand: string;
      variant: string;
      revision: string;
      identifiers: ReadonlyArray<{ readonly kind: string; readonly namespace: string; readonly value: string }>;
    }) => ({
      ...board,
      identifiers: [...board.identifiers]
        .map((id) => `${id.kind}:${id.namespace}:${id.value}`)
        .sort(),
    });
    if (
      JSON.stringify(catalog.boards.map(normalizedBoard)) !==
      JSON.stringify(expectedBoards.map(normalizedBoard))
    ) {
      throw new Error('CONFIG_DRIFT: reviewed US catalog boards/identifiers differ from the approved set/order');
    }
  },
  mapSourceItems({ sourceKey, source, catalog, homepageOrigin, globalMpnBoards }) {
    const route = US_ROUTE_MAP.get(sourceKey);
    if (!route) throw new Error(`CONFIG_DRIFT: unknown reviewed US source ${sourceKey}`);
    if (source.items.length !== 1) {
      throw new Error(`CONFIG_DRIFT: source ${sourceKey} must cover exactly its reviewed product route`);
    }
    const item = source.items[0]!;
    if (item.productId !== route.productId) {
      throw new Error(`CONFIG_DRIFT: source ${sourceKey} product ID differs from reviewed route`);
    }
    if (normalizeMpn(item.mpn) !== normalizeMpn(route.mpn)) {
      throw new Error(`CONFIG_DRIFT: source ${sourceKey} MPN differs from reviewed route`);
    }
    if (item.url !== route.url) {
      const origin = urlOrigin(item.url, `${sourceKey} ${item.productId}`);
      if (origin !== homepageOrigin) {
        throw new Error(`CONFIG_DRIFT: product URL origin mismatch for ${sourceKey}`);
      }
      throw new Error(`CONFIG_DRIFT: source ${sourceKey} URL differs from exact reviewed product route`);
    }
    const origin = urlOrigin(item.url, `${sourceKey} ${item.productId}`);
    if (origin !== homepageOrigin || origin !== route.origin) {
      throw new Error(`CONFIG_DRIFT: product URL origin mismatch for ${sourceKey}`);
    }
    const board = catalog.boards.find((candidate) => candidate.slug === route.boardSlug);
    if (!board) throw new Error(`CONFIG_DRIFT: board ${route.boardSlug} missing from reviewed US catalog`);
    if (board.configSlug !== route.configSlug) {
      throw new Error(`CONFIG_DRIFT: configuration mapping mismatch for ${sourceKey}`);
    }
    const mpnId = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
    if (!mpnId || normalizeMpn(mpnId.value) !== normalizeMpn(item.mpn)) {
      throw new Error(`CONFIG_DRIFT: MPN mapping mismatch for ${sourceKey}`);
    }
    const mappedBoard = globalMpnBoards.get(normalizeMpn(item.mpn));
    if (!mappedBoard || mappedBoard.slug !== board.slug) {
      throw new Error(`CONFIG_DRIFT: MPN mapping mismatch for ${sourceKey}`);
    }
    return [{ item, board }];
  },
  createAdapter: usCreateAdapter,
  validateRegionEvidence(regionEvidence, attrs) {
    if (regionEvidence === 'US-online' && attrs.regionStatus === 'verified') {
      return { ok: true, region: null };
    }
    if (
      regionEvidence.length === 0 ||
      attrs.regionStatus === undefined ||
      attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED'
    ) {
      return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
    }
    if (attrs.regionStatus !== 'verified') {
      return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
    }
    return { ok: false, code: 'REGION_MISMATCH' };
  },
};

const RU_R5_DESCRIPTOR: ReviewedDeploymentDescriptor = {
  deploymentKey: 'ru-moscow-r5',
  role: 'supplement',
  marketKey: 'ru-moscow',
  watchlistPath: 'fixtures/watchlist-ru-r5.json',
  catalogPath: 'fixtures/catalog/watchlist-ru-r5.json',
  watchlistVersion: 'ru-r5',
  catalogVersion: 'ru-r5',
  rulesVersion: 'ru-r5',
  currency: 'RUB',
  locale: 'ru-RU',
  channel: 'web',
  market: {
    key: 'ru-moscow',
    country: 'RU',
    region: 'Москва',
    displayName: 'Москва',
    tz: 'Europe/Moscow',
  },
  sourceKeys: KNS_SOURCE_KEYS,
  sellerKeys: KNS_SELLER_KEYS,
  origins: {
    kns: KNS_ORIGIN,
  },
  policyVersion: 1,
  boundaryVersion: 1,
  requestContexts: KNS_REQUEST_CONTEXT,
  adapterBuilds: KNS_ADAPTER_BUILDS,
  liveLanguageHeader: 'ru-RU,ru;q=0.9',
  pins: RU_R5_REVIEWED_PINS,
  validateCatalogShape(catalog) {
    const expectedFamilies = [
      { slug: 'nvidia-geforce-rtx-5060-ti', vendor: 'NVIDIA', model: 'GeForce RTX 5060 Ti' },
    ];
    const expectedConfigs = [
      {
        slug: 'rtx-5060-ti-16gb-gddr7-desktop',
        familySlug: 'nvidia-geforce-rtx-5060-ti',
        vramMiB: 16384,
        memoryType: 'GDDR7',
        form: 'desktop',
      },
    ];
    const expectedBoards = [
      {
        slug: 'asus-dual-rtx5060ti-o16g',
        configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
        brand: 'ASUS',
        variant: 'Dual OC 16GB',
        revision: '',
        identifiers: [{ kind: 'mpn', namespace: 'global', value: 'DUAL-RTX5060TI-O16G' }],
      },
    ];
    if (
      catalog.families.length !== 1 ||
      JSON.stringify(catalog.families) !== JSON.stringify(expectedFamilies) ||
      catalog.configs.length !== 1 ||
      JSON.stringify(catalog.configs) !== JSON.stringify(expectedConfigs) ||
      catalog.boards.length !== 1 ||
      JSON.stringify(catalog.boards) !== JSON.stringify(expectedBoards)
    ) {
      throw new Error(
        'CONFIG_DRIFT: reviewed ru-moscow-r5 catalog must contain exactly the approved family/configuration/board literals',
      );
    }
  },
  mapSourceItems({ sourceKey, source, catalog, homepageOrigin, globalMpnBoards }) {
    if (sourceKey !== 'kns') {
      throw new Error(`CONFIG_DRIFT: unknown reviewed ru-moscow-r5 source ${sourceKey}`);
    }
    if (source.items.length !== 1) {
      throw new Error('CONFIG_DRIFT: source kns must cover exactly its reviewed product route');
    }
    const item = source.items[0]!;
    if (item.productId !== KNS_REQUIRED.productId) {
      throw new Error('CONFIG_DRIFT: source kns product ID differs from reviewed route');
    }
    if (normalizeMpn(item.mpn) !== normalizeMpn(KNS_REQUIRED.mpn)) {
      throw new Error('CONFIG_DRIFT: source kns MPN differs from reviewed route');
    }
    if (item.url !== KNS_URL) {
      throw new Error('CONFIG_DRIFT: source kns URL differs from exact reviewed product route');
    }
    const origin = urlOrigin(item.url, `${sourceKey} ${item.productId}`);
    if (origin !== homepageOrigin || origin !== KNS_ORIGIN) {
      throw new Error('CONFIG_DRIFT: product URL origin mismatch for kns');
    }
    const board = catalog.boards.find((candidate) => candidate.slug === KNS_REQUIRED.boardSlug);
    if (!board) throw new Error('CONFIG_DRIFT: board asus-dual-rtx5060ti-o16g missing from reviewed ru-r5 catalog');
    if (board.configSlug !== KNS_REQUIRED.configSlug) {
      throw new Error('CONFIG_DRIFT: configuration mapping mismatch for kns');
    }
    const mpnId = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
    if (!mpnId || normalizeMpn(mpnId.value) !== normalizeMpn(item.mpn)) {
      throw new Error('CONFIG_DRIFT: MPN mapping mismatch for kns');
    }
    const mappedBoard = globalMpnBoards.get(normalizeMpn(item.mpn));
    if (!mappedBoard || mappedBoard.slug !== board.slug) {
      throw new Error('CONFIG_DRIFT: MPN mapping mismatch for kns');
    }
    return [{ item, board }];
  },
  createAdapter: knsCreateAdapter,
  validateRegionEvidence(regionEvidence, attrs, scopeRegion) {
    if (scopeRegion !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
    if (attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED') {
      return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
    }
    if (attrs.regionStatus !== undefined) return { ok: false, code: 'REGION_MISMATCH' };
    if (regionEvidence !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
    return { ok: true, region: scopeRegion };
  },
};

export const REVIEWED_DESCRIPTORS: Readonly<Record<ReviewedMarketKey, ReviewedDeploymentDescriptor>> = {
  'ru-moscow': RF_DESCRIPTOR,
  'us-online': US_DESCRIPTOR,
};

export const REVIEWED_DEPLOYMENT_DESCRIPTORS: Readonly<
  Record<ReviewedDeploymentKey, ReviewedDeploymentDescriptor>
> = {
  'ru-moscow': RF_DESCRIPTOR,
  'us-online': US_DESCRIPTOR,
  'ru-moscow-r5': RU_R5_DESCRIPTOR,
};

export function isReviewedMarketKey(value: string): value is ReviewedMarketKey {
  return (REVIEWED_MARKET_KEYS as readonly string[]).includes(value);
}

export function isReviewedDeploymentKey(value: string): value is ReviewedDeploymentKey {
  return (REVIEWED_DEPLOYMENT_KEYS as readonly string[]).includes(value);
}

export function reviewedDescriptorForDeployment(deploymentKey: string): ReviewedDeploymentDescriptor {
  if (!isReviewedDeploymentKey(deploymentKey)) {
    throw new Error(`CONFIG_DRIFT: unknown reviewed deployment: ${deploymentKey}`);
  }
  return REVIEWED_DEPLOYMENT_DESCRIPTORS[deploymentKey];
}

export interface ReviewedDeploymentSelection {
  marketKey: ReviewedMarketKey;
  deploymentKey: ReviewedDeploymentKey;
  descriptor: ReviewedDeploymentDescriptor;
}

/**
 * Closed operational selector: GPU_LEDGER_DEPLOYMENT is absent for the market's original or names
 * an explicit original/matching admitted supplement. GPU_LEDGER_MARKET keeps its default meaning.
 */
export function resolveReviewedDeploymentSelector(input: {
  market?: string | null | undefined;
  deployment?: string | null | undefined;
}): ReviewedDeploymentSelection {
  const marketKey = resolveReviewedMarketKey(input.market);
  const rawDeployment = input.deployment;
  if (rawDeployment === undefined || rawDeployment === null || rawDeployment.trim().length === 0) {
    const deploymentKey = ORIGINAL_DEPLOYMENT_BY_MARKET[marketKey];
    return {
      marketKey,
      deploymentKey,
      descriptor: REVIEWED_DEPLOYMENT_DESCRIPTORS[deploymentKey],
    };
  }
  const trimmed = rawDeployment.trim();
  if (!isReviewedDeploymentKey(trimmed)) {
    throw new Error(`CONFIG_DRIFT: unknown reviewed deployment selector: ${trimmed}`);
  }
  const descriptor = REVIEWED_DEPLOYMENT_DESCRIPTORS[trimmed];
  if (descriptor.marketKey !== marketKey) {
    throw new Error(
      `CONFIG_DRIFT: reviewed deployment ${trimmed} does not belong to market ${marketKey}`,
    );
  }
  return { marketKey, deploymentKey: trimmed, descriptor };
}

/** Parse the operational market selector; absence keeps RF compatibility. */
export function resolveReviewedMarketKey(value: string | undefined | null): ReviewedMarketKey {
  if (value === undefined || value === null || value.trim().length === 0) {
    return DEFAULT_REVIEWED_MARKET_KEY;
  }
  const trimmed = value.trim();
  if (isReviewedMarketKey(trimmed)) return trimmed;
  throw new Error(`CONFIG_DRIFT: unknown reviewed market selector: ${trimmed}`);
}

export function reviewedDescriptorForMarket(marketKey: string): ReviewedDeploymentDescriptor {
  if (!isReviewedMarketKey(marketKey)) {
    throw new Error(`CONFIG_DRIFT: unknown reviewed market: ${marketKey}`);
  }
  return REVIEWED_DESCRIPTORS[marketKey];
}

export function reviewedCurrencyForMarket(marketKey: string): string | null {
  return isReviewedMarketKey(marketKey) ? REVIEWED_DESCRIPTORS[marketKey].currency : null;
}

export function reviewedRegionForEvidence(
  marketKey: string,
  regionEvidence: string,
  attrs: Record<string, string>,
  scopeRegion: string | null,
): { ok: true; region: string | null } | { ok: false; code: 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH' } {
  if (!isReviewedMarketKey(marketKey)) {
    return regionEvidence === scopeRegion
      ? { ok: true, region: scopeRegion }
      : { ok: false, code: 'REGION_MISMATCH' };
  }
  return REVIEWED_DESCRIPTORS[marketKey].validateRegionEvidence(regionEvidence, attrs, scopeRegion);
}

export function reviewedRegionForDeployment(
  deploymentKey: string,
  regionEvidence: string,
  attrs: Record<string, string>,
  scopeRegion: string | null,
): { ok: true; region: string | null } | { ok: false; code: 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH' } {
  if (!isReviewedDeploymentKey(deploymentKey)) {
    return regionEvidence === scopeRegion
      ? { ok: true, region: scopeRegion }
      : { ok: false, code: 'REGION_MISMATCH' };
  }
  return REVIEWED_DEPLOYMENT_DESCRIPTORS[deploymentKey].validateRegionEvidence(
    regionEvidence,
    attrs,
    scopeRegion,
  );
}

export function reviewedCurrencyForDeployment(deploymentKey: string): string | null {
  return isReviewedDeploymentKey(deploymentKey)
    ? REVIEWED_DEPLOYMENT_DESCRIPTORS[deploymentKey].currency
    : null;
}

function validateWatchlistAndCatalog(
  rawWatchlist: unknown,
  rawCatalog: unknown,
  descriptor: ReviewedDeploymentDescriptor,
): { watchlist: ReturnType<typeof watchlistSchema.parse>; catalog: CatalogFixture } {
  const watchlist = watchlistSchema.parse(rawWatchlist);
  const catalog = catalogFixtureSchema.parse(rawCatalog);

  if (watchlist.version !== descriptor.watchlistVersion) {
    throw new Error('CONFIG_DRIFT: reviewed watchlist version changed');
  }
  if (catalog.version !== descriptor.catalogVersion) {
    throw new Error('CONFIG_DRIFT: reviewed catalog version changed');
  }
  const expectedMarket = descriptor.market;
  if (
    watchlist.market.key !== expectedMarket.key ||
    watchlist.market.country !== expectedMarket.country ||
    watchlist.market.region !== expectedMarket.region ||
    watchlist.market.displayName !== expectedMarket.displayName ||
    watchlist.market.tz !== expectedMarket.tz
  ) {
    throw new Error(
      `CONFIG_DRIFT: reviewed market must be ${expectedMarket.key} / ${expectedMarket.country} / ${String(expectedMarket.region)} / ${expectedMarket.displayName} / ${expectedMarket.tz}`,
    );
  }
  const sourceKeys = Object.keys(watchlist.sources).sort();
  if (
    sourceKeys.length !== descriptor.sourceKeys.length ||
    sourceKeys.join(',') !== [...descriptor.sourceKeys].sort().join(',') ||
    descriptor.sourceKeys.some((key) => !watchlist.sources[key])
  ) {
    throw new Error(`CONFIG_DRIFT: reviewed source set for ${descriptor.marketKey} must be exactly ${descriptor.sourceKeys.join(', ')}`);
  }

  assertUnique(catalog.families.map((row) => row.slug), 'family slug');
  assertUnique(catalog.configs.map((row) => row.slug), 'config slug');
  assertUnique(catalog.boards.map((row) => row.slug), 'board slug');
  assertUnique(
    catalog.boards.flatMap((board) =>
      board.identifiers.map((id) => `${id.kind}:${id.namespace}:${id.kind === 'mpn' ? normalizeMpn(id.value) : id.value}`),
    ),
    'catalog identifier',
  );
  const catalogMpns = catalog.boards.flatMap((board) =>
    board.identifiers.filter((id) => id.kind === 'mpn').map((id) => `${id.namespace}:${normalizeMpn(id.value)}`),
  );
  assertUnique(catalogMpns, 'catalog MPN');
  const familySlugs = new Set(catalog.families.map((row) => row.slug));
  const configSlugs = new Set(catalog.configs.map((row) => row.slug));
  for (const config of catalog.configs) {
    if (!familySlugs.has(config.familySlug)) {
      throw new Error(`CONFIG_DRIFT: config ${config.slug} references unknown family`);
    }
  }
  const usedFamilies = new Set(catalog.configs.map((row) => row.familySlug));
  for (const family of catalog.families) {
    if (!usedFamilies.has(family.slug)) {
      throw new Error(`CONFIG_DRIFT: orphan family ${family.slug} is not referenced by any configuration`);
    }
  }
  const usedConfigs = new Set(catalog.boards.map((row) => row.configSlug));
  for (const config of catalog.configs) {
    if (!usedConfigs.has(config.slug)) {
      throw new Error(`CONFIG_DRIFT: orphan configuration ${config.slug} is not referenced by any board`);
    }
  }
  for (const board of catalog.boards) {
    if (!configSlugs.has(board.configSlug)) {
      throw new Error(`CONFIG_DRIFT: board ${board.slug} references unknown config`);
    }
    if (board.identifiers.filter((id) => id.kind === 'mpn' && id.namespace === 'global').length !== 1) {
      throw new Error(`CONFIG_DRIFT: board ${board.slug} must have exactly one reviewed global MPN`);
    }
  }
  descriptor.validateCatalogShape(catalog);

  return { watchlist, catalog };
}

function buildReviewedConfig(
  watchlist: ReturnType<typeof watchlistSchema.parse>,
  catalog: CatalogFixture,
  safetyPolicy: SafetyPolicy,
  descriptor: ReviewedDeploymentDescriptor,
): ReviewedConfig {
  validateSafetyPolicy(safetyPolicy);
  const catalogProjection = normalizeCatalog(catalog);
  const catalogDigest = digestValue(catalogProjection);
  const semanticWatchlist = {
    version: watchlist.version,
    market: {
      key: watchlist.market.key,
      country: watchlist.market.country,
      region: watchlist.market.region,
      displayName: watchlist.market.displayName,
      tz: watchlist.market.tz,
    },
    sources: Object.fromEntries(
      descriptor.sourceKeys.map((key) => {
        const source = watchlist.sources[key]!;
        return [
          key,
          {
            sourceKey: source.sourceKey,
            storeName: source.storeName,
            homepage: source.homepage,
            enabled: source.enabled,
            policyVersion: source.policyVersion,
            rights: source.rights,
            trustClass: source.trustClass,
            locale: source.locale,
            channel: source.channel,
            assortment: source.assortment,
            boundaryVersion: source.boundaryVersion,
            region: source.region,
            requestHeaders: source.requestHeaders ?? null,
            items: source.items.map((item) => ({
              mpn: item.mpn,
              productId: item.productId,
              url: item.url,
            })),
          },
        ];
      }),
    ),
  };
  const semanticConfigDigest = digestValue({
    format: 1,
    catalogDigest,
    watchlist: semanticWatchlist,
  });
  if (catalogDigest !== descriptor.pins.catalogDigest) {
    throw new Error('CONFIG_DRIFT: reviewed catalog digest changed');
  }
  if (semanticConfigDigest !== descriptor.pins.semanticConfigDigest) {
    throw new Error('CONFIG_DRIFT: reviewed watchlist/catalog semantic digest changed');
  }

  const globalMpnBoards = new Map<string, (typeof catalog.boards)[number]>();
  for (const board of catalog.boards) {
    const mpn = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
    if (mpn) globalMpnBoards.set(normalizeMpn(mpn.value), board);
  }

  const sources: Record<string, NormalizedSourceConfig> = {};
  const boundaryMap = new Map<string, { boundary: ReviewedBoundary; boundaryDigest: string }>();
  const referencedBoards = new Set<string>();
  for (const key of descriptor.sourceKeys) {
    const raw = watchlist.sources[key];
    if (!raw) throw new Error(`CONFIG_DRIFT: missing source ${key}`);
    const source: WatchlistSourceFixture = raw;
    if (source.sourceKey !== key) throw new Error(`CONFIG_DRIFT: sourceKey mismatch for ${key}`);
    if (source.locale !== descriptor.locale || source.channel !== descriptor.channel) {
      throw new Error(`CONFIG_DRIFT: source ${key} must be ${descriptor.locale}/${descriptor.channel}`);
    }
    if (source.region !== descriptor.market.region) {
      throw new Error(`CONFIG_DRIFT: source ${key} region must be ${String(descriptor.market.region)}`);
    }
    if (source.policyVersion !== descriptor.policyVersion) {
      throw new Error(`CONFIG_DRIFT: source ${key} policy version must be ${descriptor.policyVersion}`);
    }
    if (source.boundaryVersion !== descriptor.boundaryVersion) {
      throw new Error(`CONFIG_DRIFT: source ${key} boundary version must be ${descriptor.boundaryVersion}`);
    }
    const homepageOrigin = urlOrigin(source.homepage, `${key} homepage`);
    if (homepageOrigin !== `https://${new URL(source.homepage).hostname}`) {
      throw new Error('CONFIG_DRIFT: homepage not canonical');
    }
    if (homepageOrigin !== descriptor.origins[key]) {
      throw new Error(`CONFIG_DRIFT: source ${key} origin differs from reviewed origin`);
    }
    const recipe = descriptor.requestContexts[key];
    if (!recipe) throw new Error(`CONFIG_DRIFT: missing request context recipe for ${key}`);
    const headers = source.requestHeaders ?? {};
    const headerKeys = Object.keys(headers).sort();
    const recipeKeys = Object.keys(recipe.headers).sort();
    if (
      headerKeys.join(',') !== recipeKeys.join(',') ||
      recipeKeys.some((name) => headers[name] !== recipe.headers[name])
    ) {
      throw new Error(`CONFIG_DRIFT: reviewed request headers changed for ${key}`);
    }

    const itemMpns = source.items.map((item) => normalizeMpn(item.mpn));
    const itemIds = source.items.map((item) => item.productId);
    const itemUrls = source.items.map((item) => item.url);
    assertUnique(itemMpns, `${key} MPN`);
    assertUnique(itemIds, `${key} product ID`);
    assertUnique(itemUrls, `${key} URL`);

    const mapped = descriptor.mapSourceItems({
      sourceKey: key,
      source,
      catalog,
      homepageOrigin,
      globalMpnBoards,
    });
    const items: NormalizedSourceConfig['items'] = [];
    for (const { item, board } of mapped) {
      referencedBoards.add(board.slug);
      const origin = urlOrigin(item.url, `${key} ${item.productId}`);
      items.push({
        key: `product:${item.productId}`,
        productId: item.productId,
        mpn: item.mpn,
        url: item.url,
        origin,
        boardSlug: board.slug,
        configSlug: board.configSlug,
      });
    }

    const contextDigest = digestValue({
      id: recipe.id,
      sourceKey: recipe.sourceKey,
      headers: recipe.headers,
    });
    const comparisonDigest = digestValue({
      sourceKey: key,
      marketKey: watchlist.market.key,
      region: source.region,
      locale: source.locale,
      channel: source.channel,
      assortment: source.assortment,
      sellerKey: descriptor.sellerKeys[key]!,
      requestContextId: recipe.id,
      contextDigest,
      products: items
        .map((item) => ({
          requestKey: item.key,
          productId: item.productId,
          mpn: normalizeMpn(item.mpn),
          boardSlug: item.boardSlug,
          configSlug: item.configSlug,
          url: item.url,
        }))
        .sort((a, b) => (a.requestKey < b.requestKey ? -1 : a.requestKey > b.requestKey ? 1 : 0)),
    });
    const sourceScope: SourceScope = {
      sourceKey: key,
      country: watchlist.market.country,
      region: source.region,
      locale: source.locale,
      channel: source.channel,
      assortment: source.assortment,
      boundaryVersion: source.boundaryVersion,
      timezone: watchlist.market.tz,
    };
    const expectedRequests: ReviewedRequiredRequest[] = items.map((item) => ({
      key: item.key,
      url: item.url,
      purpose: 'product',
      origin: item.origin,
      productId: item.productId,
      mpn: item.mpn,
      boardSlug: item.boardSlug,
      configSlug: item.configSlug,
      sellerKey: descriptor.sellerKeys[key]!,
      requestContextId: recipe.id,
    }));
    const acquisitionContractDigest = digestValue({
      market: watchlist.market,
      scope: sourceScope,
      expectedRequests,
      contextDigest,
      physicalResponseContract: {
        status: 200,
        mediaType: 'text/html',
        charset: 'utf-8',
        maxBytes: safetyPolicy.maxResponseBytes,
      },
      acquisitionPolicyVersion: safetyPolicy.version,
    });
    const interpretationContractDigest = digestValue({
      adapterBuild: descriptor.adapterBuilds[key],
      rulesVersion: descriptor.rulesVersion,
      catalogDigest,
      comparisonDigest,
    });
    const boundary: ReviewedBoundary = {
      format: 2,
      marketKey: watchlist.market.key,
      scope: sourceScope,
      sourceHomepage: source.homepage,
      expectedRequests,
      contextDigest,
      comparisonDigest,
      policy: {
        version: source.policyVersion,
        rights: source.rights,
        trustClass: source.trustClass,
        safety: safetyPolicy,
      },
      adapterBuild: descriptor.adapterBuilds[key]!,
      rulesVersion: descriptor.rulesVersion,
      catalogVersion: descriptor.catalogVersion,
      catalogDigest,
      acquisitionContractDigest,
      interpretationContractDigest,
    };
    const boundaryDigest = digestValue(boundary);
    const defaultSafety =
      safetyPolicy.version === REVIEWED_SAFETY_POLICY.version &&
      canonicalJson(safetyPolicy) === canonicalJson(REVIEWED_SAFETY_POLICY);
    if (defaultSafety && boundaryDigest !== descriptor.pins.boundaryDigests[key]) {
      throw new Error(`CONFIG_DRIFT: reviewed boundary digest changed for ${key}`);
    }
    sources[key] = {
      key,
      sourceKey: key,
      storeName: source.storeName,
      homepage: source.homepage,
      enabled: source.enabled,
      policyVersion: source.policyVersion,
      rights: source.rights,
      trustClass: source.trustClass,
      locale: source.locale,
      channel: source.channel,
      assortment: source.assortment,
      boundaryVersion: source.boundaryVersion,
      region: source.region,
      requestContextId: recipe.id,
      sellerKey: descriptor.sellerKeys[key]!,
      items,
    };
    boundaryMap.set(key, { boundary, boundaryDigest });
  }
  for (const board of catalog.boards) {
    if (!referencedBoards.has(board.slug)) {
      throw new Error(`CONFIG_DRIFT: catalog board ${board.slug} is not referenced by any reviewed source item`);
    }
  }

  const provisionDigest = digestValue({
    format: 2,
    catalogDigest,
    semanticConfigDigest,
    safetyPolicy,
    adapterBuilds: descriptor.adapterBuilds,
    rulesVersion: descriptor.rulesVersion,
    catalogVersion: descriptor.catalogVersion,
  });
  const defaultSafety =
    safetyPolicy.version === REVIEWED_SAFETY_POLICY.version &&
    canonicalJson(safetyPolicy) === canonicalJson(REVIEWED_SAFETY_POLICY);
  if (defaultSafety && provisionDigest !== descriptor.pins.provisionDigest) {
    throw new Error('CONFIG_DRIFT: reviewed provision digest changed');
  }

  return {
    marketKey: descriptor.marketKey,
    deploymentKey: descriptor.deploymentKey,
    descriptor,
    catalog,
    catalogProjection,
    catalogDigest,
    semanticConfigDigest,
    watchlistVersion: watchlist.version,
    market: watchlist.market,
    currency: descriptor.currency,
    locale: descriptor.locale,
    channel: descriptor.channel,
    rulesVersion: descriptor.rulesVersion,
    catalogVersion: descriptor.catalogVersion,
    adapterBuilds: descriptor.adapterBuilds,
    sourceKeys: descriptor.sourceKeys,
    sources,
    safetyPolicy,
    provisionDigest,
    boundary(sourceKey) {
      const found = boundaryMap.get(sourceKey);
      if (!found) throw new Error(`unknown reviewed source: ${sourceKey}`);
      return found;
    },
    pins: {
      catalogDigest: descriptor.pins.catalogDigest,
      semanticConfigDigest: descriptor.pins.semanticConfigDigest,
      boundaryDigests: descriptor.pins.boundaryDigests,
    },
  };
}

export function buildReviewedConfigFromRaw(
  rawWatchlist: unknown,
  rawCatalog: unknown,
  options: { safetyPolicy?: SafetyPolicy; marketKey?: string; deploymentKey?: string } = {},
): ReviewedConfig {
  const inferredMarket =
    rawWatchlist &&
    typeof rawWatchlist === 'object' &&
    typeof (rawWatchlist as { market?: { key?: unknown } }).market?.key === 'string'
      ? ((rawWatchlist as { market: { key: string } }).market.key)
      : undefined;
  const requestedMarket =
    options.marketKey ??
    (inferredMarket !== undefined && isReviewedMarketKey(inferredMarket)
      ? inferredMarket
      : DEFAULT_REVIEWED_MARKET_KEY);
  const marketKey = resolveReviewedMarketKey(requestedMarket);
  let descriptor: ReviewedDeploymentDescriptor;
  if (options.deploymentKey !== undefined) {
    const selection = resolveReviewedDeploymentSelector({
      market: marketKey,
      deployment: options.deploymentKey,
    });
    descriptor = selection.descriptor;
  } else {
    descriptor = reviewedDescriptorForMarket(marketKey);
  }
  const { watchlist, catalog } = validateWatchlistAndCatalog(rawWatchlist, rawCatalog, descriptor);
  return buildReviewedConfig(
    watchlist,
    catalog,
    options.safetyPolicy ?? REVIEWED_SAFETY_POLICY,
    descriptor,
  );
}

export async function loadReviewedConfig(
  options: {
    safetyPolicy?: SafetyPolicy;
    rootDir?: string;
    marketKey?: string;
    deploymentKey?: string;
  } = {},
): Promise<ReviewedConfig> {
  const root = options.rootDir ?? path.resolve('.');
  let selection: ReviewedDeploymentSelection;
  if (options.deploymentKey !== undefined) {
    if (options.marketKey === undefined) {
      const descriptor = reviewedDescriptorForDeployment(options.deploymentKey);
      selection = {
        marketKey: descriptor.marketKey,
        deploymentKey: descriptor.deploymentKey,
        descriptor,
      };
    } else {
      selection = resolveReviewedDeploymentSelector({
        market: options.marketKey,
        deployment: options.deploymentKey,
      });
    }
  } else {
    const marketKey = resolveReviewedMarketKey(options.marketKey);
    const deploymentKey = ORIGINAL_DEPLOYMENT_BY_MARKET[marketKey];
    selection = {
      marketKey,
      deploymentKey,
      descriptor: REVIEWED_DEPLOYMENT_DESCRIPTORS[deploymentKey],
    };
  }
  const descriptor = selection.descriptor;
  const watchlistRaw = JSON.parse(await readFile(path.join(root, descriptor.watchlistPath), 'utf8')) as unknown;
  const catalogRaw = JSON.parse(await readFile(path.join(root, descriptor.catalogPath), 'utf8')) as unknown;
  return buildReviewedConfigFromRaw(watchlistRaw, catalogRaw, {
    ...(options.safetyPolicy !== undefined ? { safetyPolicy: options.safetyPolicy } : {}),
    marketKey: selection.marketKey,
    deploymentKey: selection.deploymentKey,
  });
}

export function buildManifest(
  boundary: ReviewedBoundary,
  boundaryDigest: string,
  slot: { opensAt: Date; closesAt: Date; timezone: string },
  retryOfRunId: string | null = null,
): DailyManifest {
  return {
    format: 2,
    boundaryDigest,
    expectedRequests: boundary.expectedRequests,
    adapterBuild: boundary.adapterBuild,
    rulesVersion: boundary.rulesVersion,
    catalogVersion: boundary.catalogVersion,
    policy: boundary.policy,
    contextDigest: boundary.contextDigest,
    timezone: slot.timezone,
    opensAt: slot.opensAt.toISOString(),
    closesAt: slot.closesAt.toISOString(),
    retryOfRunId,
    ...(boundary.acquisitionContractDigest
      ? { acquisitionContractDigest: boundary.acquisitionContractDigest }
      : {}),
    ...(boundary.interpretationContractDigest
      ? { interpretationContractDigest: boundary.interpretationContractDigest }
      : {}),
  };
}

export function createReviewedAdapter(build: string): Adapter {
  for (const descriptor of Object.values(REVIEWED_DEPLOYMENT_DESCRIPTORS)) {
    const adapter = descriptor.createAdapter(build);
    if (adapter) return adapter;
  }
  throw new Error(`CONFIG_DRIFT: unknown reviewed adapter build ${build}`);
}

export function reviewedAdapterBuildForSource(sourceKey: string): string {
  for (const descriptor of Object.values(REVIEWED_DEPLOYMENT_DESCRIPTORS)) {
    if (descriptor.adapterBuilds[sourceKey]) return descriptor.adapterBuilds[sourceKey]!;
  }
  throw new Error(`CONFIG_DRIFT: unknown reviewed source ${sourceKey}`);
}
