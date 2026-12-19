import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { catalogFixtureSchema, watchlistSchema, type CatalogFixture, type WatchlistSourceFixture } from '../contracts.js';
import type { Adapter, RequestSpec, SourceScope } from './adapter.js';
import { normalizeMpn } from './identity.js';
import { StrictCitilinkDailyAdapter } from '../sources/citilink/daily-adapter.js';
import { StrictRegardDailyAdapter } from '../sources/regard/daily-adapter.js';

export const REVIEWED_SOURCE_KEYS = ['regard', 'citilink'] as const;
export type ReviewedSourceKey = (typeof REVIEWED_SOURCE_KEYS)[number];

export const REVIEWED_SELLER_KEYS: Record<ReviewedSourceKey, string> = {
  regard: 'regard',
  citilink: 'citilink',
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
  ReviewedSourceKey,
  { id: string; sourceKey: ReviewedSourceKey; headers: Record<string, string> }
> = {
  regard: { id: 'regard-moscow-v1', sourceKey: 'regard', headers: {} },
  citilink: { id: 'citilink-msk_cl-v1', sourceKey: 'citilink', headers: { Cookie: '_space=msk_cl' } },
};

export const REVIEWED_ADAPTER_BUILDS: Record<ReviewedSourceKey, string> = {
  regard: 'regard@2.0.0',
  citilink: 'citilink@2.0.0',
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
  region: string;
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
  catalog: CatalogFixture;
  catalogProjection: CatalogProjection;
  catalogDigest: string;
  semanticConfigDigest: string;
  watchlistVersion: string;
  market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  sources: Record<ReviewedSourceKey, NormalizedSourceConfig>;
  safetyPolicy: SafetyPolicy;
  provisionDigest: string;
  boundary(sourceKey: ReviewedSourceKey): { boundary: ReviewedBoundary; boundaryDigest: string };
  pins: { catalogDigest: string; semanticConfigDigest: string; boundaryDigests: Record<ReviewedSourceKey, string> };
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

function validateWatchlistAndCatalog(
  rawWatchlist: unknown,
  rawCatalog: unknown,
): { watchlist: ReturnType<typeof watchlistSchema.parse>; catalog: CatalogFixture } {
  const watchlist = watchlistSchema.parse(rawWatchlist);
  const catalog = catalogFixtureSchema.parse(rawCatalog);

  if (watchlist.market.key !== 'ru-moscow' || watchlist.market.country !== 'RU' || watchlist.market.region !== 'Москва' || watchlist.market.displayName !== 'Москва' || watchlist.market.tz !== 'Europe/Moscow') {
    throw new Error('CONFIG_DRIFT: reviewed market must be ru-moscow / RU / Москва / Europe/Moscow');
  }
  const sourceKeys = Object.keys(watchlist.sources).sort();
  if (
    sourceKeys.length !== REVIEWED_SOURCE_KEYS.length ||
    sourceKeys.join(',') !== [...REVIEWED_SOURCE_KEYS].sort().join(',') ||
    REVIEWED_SOURCE_KEYS.some((key) => !watchlist.sources[key])
  ) {
    throw new Error('CONFIG_DRIFT: reviewed source set must be exactly regard and citilink');
  }

  assertUnique(catalog.families.map((row) => row.slug), 'family slug');
  assertUnique(catalog.configs.map((row) => row.slug), 'config slug');
  assertUnique(catalog.boards.map((row) => row.slug), 'board slug');
  const catalogMpns = catalog.boards.flatMap((board) =>
    board.identifiers.filter((id) => id.kind === 'mpn').map((id) => `${id.namespace}:${normalizeMpn(id.value)}`),
  );
  assertUnique(catalogMpns, 'catalog MPN');
  const familySlugs = new Set(catalog.families.map((row) => row.slug));
  const configSlugs = new Set(catalog.configs.map((row) => row.slug));
  for (const config of catalog.configs) {
    if (!familySlugs.has(config.familySlug)) throw new Error(`CONFIG_DRIFT: config ${config.slug} references unknown family`);
  }
  for (const board of catalog.boards) {
    if (!configSlugs.has(board.configSlug)) throw new Error(`CONFIG_DRIFT: board ${board.slug} references unknown config`);
    if (board.identifiers.filter((id) => id.kind === 'mpn' && id.namespace === 'global').length !== 1) {
      throw new Error(`CONFIG_DRIFT: board ${board.slug} must have exactly one reviewed global MPN`);
    }
  }
  if (catalog.boards.length !== 3 || catalog.families.length !== 3 || catalog.configs.length !== 3) {
    throw new Error('CONFIG_DRIFT: reviewed catalog must contain the three approved boards');
  }

  return { watchlist, catalog };
}

function buildReviewedConfig(
  watchlist: ReturnType<typeof watchlistSchema.parse>,
  catalog: CatalogFixture,
  safetyPolicy: SafetyPolicy,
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
      REVIEWED_SOURCE_KEYS.map((key) => {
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
  if (catalogDigest !== REVIEWED_PINS.catalogDigest) {
    throw new Error('CONFIG_DRIFT: reviewed catalog digest changed');
  }
  if (semanticConfigDigest !== REVIEWED_PINS.semanticConfigDigest) {
    throw new Error('CONFIG_DRIFT: reviewed watchlist/catalog semantic digest changed');
  }

  const globalMpnBoards = new Map<string, (typeof catalog.boards)[number]>();
  for (const board of catalog.boards) {
    const mpn = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
    if (mpn) globalMpnBoards.set(normalizeMpn(mpn.value), board);
  }

  const sources = {} as Record<ReviewedSourceKey, NormalizedSourceConfig>;
  const boundaryMap = new Map<ReviewedSourceKey, { boundary: ReviewedBoundary; boundaryDigest: string }>();
  for (const key of REVIEWED_SOURCE_KEYS) {
    const raw = watchlist.sources[key];
    if (!raw) throw new Error(`CONFIG_DRIFT: missing source ${key}`);
    const source: WatchlistSourceFixture = raw;
    if (source.sourceKey !== key) throw new Error(`CONFIG_DRIFT: sourceKey mismatch for ${key}`);
    if (source.locale !== 'ru-RU' || source.channel !== 'web') throw new Error(`CONFIG_DRIFT: source ${key} must be ru-RU/web`);
    if (source.region !== 'Москва') throw new Error(`CONFIG_DRIFT: source ${key} region must be Москва`);
    const homepageOrigin = urlOrigin(source.homepage, `${key} homepage`);
    if (homepageOrigin !== `https://${new URL(source.homepage).hostname}`) throw new Error('CONFIG_DRIFT: homepage not canonical');
    const recipe = REVIEWED_REQUEST_CONTEXT[key];
    const headers = source.requestHeaders ?? {};
    const headerKeys = Object.keys(headers).sort();
    const recipeKeys = Object.keys(recipe.headers).sort();
    if (headerKeys.join(',') !== recipeKeys.join(',') || recipeKeys.some((name) => headers[name] !== recipe.headers[name])) {
      throw new Error(`CONFIG_DRIFT: reviewed request headers changed for ${key}`);
    }

    const itemMpns = source.items.map((item) => normalizeMpn(item.mpn));
    const itemIds = source.items.map((item) => item.productId);
    const itemUrls = source.items.map((item) => item.url);
    assertUnique(itemMpns, `${key} MPN`);
    assertUnique(itemIds, `${key} product ID`);
    assertUnique(itemUrls, `${key} URL`);

    // Watchlist order is normalized into catalog order below.
    if (source.items.length !== catalog.boards.length) {
      throw new Error(`CONFIG_DRIFT: source ${key} must cover every reviewed board`);
    }
    const items: NormalizedSourceConfig['items'] = [];
    for (const board of catalog.boards) {
      const mpnId = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
      if (!mpnId) throw new Error(`CONFIG_DRIFT: board ${board.slug} missing global MPN`);
      const normalizedMpn = normalizeMpn(mpnId.value);
      const item = source.items.find((candidate) => normalizeMpn(candidate.mpn) === normalizedMpn);
      if (!item) throw new Error(`CONFIG_DRIFT: source ${key} missing reviewed product ${board.slug}`);
      const mappedBoard = globalMpnBoards.get(normalizedMpn);
      if (!mappedBoard || mappedBoard.slug !== board.slug) throw new Error(`CONFIG_DRIFT: MPN mapping mismatch for ${key}`);
      const origin = urlOrigin(item.url, `${key} ${item.productId}`);
      if (origin !== homepageOrigin) throw new Error(`CONFIG_DRIFT: product URL origin mismatch for ${key}`);
      const pathname = new URL(item.url).pathname;
      if (key === 'regard') {
        if (!pathname.startsWith(`/product/${item.productId}/`)) throw new Error('CONFIG_DRIFT: Regard URL product ID mismatch');
      } else if (!pathname.startsWith('/product/') || !pathname.endsWith(`-${item.productId}/`)) {
        throw new Error('CONFIG_DRIFT: Citilink URL product ID mismatch');
      }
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
      sellerKey: REVIEWED_SELLER_KEYS[key],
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
      sellerKey: REVIEWED_SELLER_KEYS[key],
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
      adapterBuild: REVIEWED_ADAPTER_BUILDS[key],
      rulesVersion: REVIEWED_RULES_VERSION,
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
      adapterBuild: REVIEWED_ADAPTER_BUILDS[key],
      rulesVersion: REVIEWED_RULES_VERSION,
      catalogVersion: REVIEWED_CATALOG_VERSION,
      catalogDigest,
      acquisitionContractDigest,
      interpretationContractDigest,
    };
    const boundaryDigest = digestValue(boundary);
    if (
      safetyPolicy.version === REVIEWED_SAFETY_POLICY.version &&
      canonicalJson(safetyPolicy) === canonicalJson(REVIEWED_SAFETY_POLICY) &&
      boundaryDigest !== REVIEWED_PINS.boundaryDigests[key]
    ) {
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
      sellerKey: REVIEWED_SELLER_KEYS[key],
      items,
    };
    boundaryMap.set(key, { boundary, boundaryDigest });
  }

  const provisionDigest = digestValue({
    format: 2,
    catalogDigest,
    semanticConfigDigest,
    safetyPolicy,
    adapterBuilds: REVIEWED_ADAPTER_BUILDS,
    rulesVersion: REVIEWED_RULES_VERSION,
    catalogVersion: REVIEWED_CATALOG_VERSION,
  });

  return {
    catalog,
    catalogProjection,
    catalogDigest,
    semanticConfigDigest,
    watchlistVersion: watchlist.version,
    market: watchlist.market,
    sources,
    safetyPolicy,
    provisionDigest,
    boundary(sourceKey) {
      const found = boundaryMap.get(sourceKey);
      if (!found) throw new Error(`unknown reviewed source: ${sourceKey}`);
      return found;
    },
    pins: {
      catalogDigest: REVIEWED_PINS.catalogDigest,
      semanticConfigDigest: REVIEWED_PINS.semanticConfigDigest,
      boundaryDigests: REVIEWED_PINS.boundaryDigests,
    },
  };
}

export function buildReviewedConfigFromRaw(
  rawWatchlist: unknown,
  rawCatalog: unknown,
  options: { safetyPolicy?: SafetyPolicy } = {},
): ReviewedConfig {
  const { watchlist, catalog } = validateWatchlistAndCatalog(rawWatchlist, rawCatalog);
  return buildReviewedConfig(watchlist, catalog, options.safetyPolicy ?? REVIEWED_SAFETY_POLICY);
}

export async function loadReviewedConfig(
  options: { safetyPolicy?: SafetyPolicy; rootDir?: string } = {},
): Promise<ReviewedConfig> {
  const root = options.rootDir ?? path.resolve('.');
  const watchlistRaw = JSON.parse(await readFile(path.join(root, 'fixtures/watchlist-v1.json'), 'utf8')) as unknown;
  const catalogRaw = JSON.parse(await readFile(path.join(root, 'fixtures/catalog/watchlist-v1.json'), 'utf8')) as unknown;
  return buildReviewedConfigFromRaw(watchlistRaw, catalogRaw, options);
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
  if (build === REVIEWED_ADAPTER_BUILDS.regard) return new StrictRegardDailyAdapter('2.0.0');
  if (build === REVIEWED_ADAPTER_BUILDS.citilink) return new StrictCitilinkDailyAdapter('2.0.0');
  throw new Error(`CONFIG_DRIFT: unknown reviewed adapter build ${build}`);
}

export function reviewedAdapterBuildForSource(sourceKey: ReviewedSourceKey): string {
  return REVIEWED_ADAPTER_BUILDS[sourceKey];
}
