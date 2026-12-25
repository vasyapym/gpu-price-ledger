import type { CatalogFixture } from '../contracts.js';
import { isMarketKey, marketFor, type Market, type MarketKey } from '../markets.js';
import { SOURCES } from '../sources/registry.js';
import { readCatalogs, readLock } from '../sources/lock.js';
import { reviewedSourcesOf, type ReviewedSource } from '../sources/reviewed.js';
import { normalizeMpn } from './identity.js';
import { drift } from '../sources/contract.js';
import type { SourceLock } from '../sources/lock.js';
import { digestValue } from './canonical-json.js';
import {
  buildSourceBoundary,
  normalizeCatalog,
  REVIEWED_RULES_VERSION,
  REVIEWED_SAFETY_POLICY,
  validateSafetyPolicy,
  type CatalogProjection,
  type ReviewedBoundary,
  type SafetyPolicy,
} from './boundary.js';

export const DEFAULT_MARKET_KEY: MarketKey = 'ru-moscow';

/** True means the worker code is implemented; it does NOT certify source semantics or commissioning. */
export const LIVE_WORKER_IMPLEMENTED = true;

/** Parse the operational market selector; absence keeps the Moscow default. */
export function resolveMarketKey(value: string | undefined | null): MarketKey {
  if (value === undefined || value === null || value.trim().length === 0) {
    return DEFAULT_MARKET_KEY;
  }
  const trimmed = value.trim();
  if (isMarketKey(trimmed)) return trimmed;
  throw new Error(`CONFIG_DRIFT: unknown reviewed market selector: ${trimmed}`);
}

export interface MarketConfig {
  readonly format: 2;
  readonly marketKey: MarketKey;
  readonly deploymentKey: MarketKey;
  readonly market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  readonly currency: string;
  readonly locale: string;
  readonly channel: string;
  readonly catalog: CatalogFixture;
  readonly catalogProjection: CatalogProjection;
  readonly rulesVersion: string;
  readonly adapterBuilds: Readonly<Record<string, string>>;
  readonly sourceKeys: readonly string[];
  readonly sources: Readonly<Record<string, ReviewedSource>>;
  readonly safetyPolicy: SafetyPolicy;
  readonly provisionDigest: string;
  boundary(key: string): { boundary: ReviewedBoundary; boundaryDigest: string };
}

export const marketIdentity = (market: Market, safetyPolicy: SafetyPolicy): string =>
  digestValue({
    format: 3,
    market: {
      key: market.key,
      country: market.country,
      region: market.region,
      displayName: market.displayName,
      tz: market.tz,
      currency: market.currency,
      locale: market.locale,
      channel: market.channel,
    },
    safetyPolicy,
  });

export function selectCatalog(
  catalogs: readonly CatalogFixture[],
  mpns: readonly string[],
  version: string,
): CatalogFixture {
  const wanted = new Set(mpns.map(normalizeMpn));
  const boards = catalogs.flatMap((catalog) => catalog.boards).filter((board) =>
    board.identifiers.some(
      (identifier) =>
        identifier.kind === 'mpn' &&
        identifier.namespace === 'global' &&
        wanted.has(normalizeMpn(identifier.value)),
    ),
  );
  const configSlugs = new Set(boards.map((board) => board.configSlug));
  const configs = catalogs
    .flatMap((catalog) => catalog.configs)
    .filter((config) => configSlugs.has(config.slug));
  const familySlugs = new Set(configs.map((config) => config.familySlug));
  const families = catalogs
    .flatMap((catalog) => catalog.families)
    .filter((family) => familySlugs.has(family.slug));
  return { version, families, configs, boards };
}

export function buildMarketConfig(
  key: string,
  input: {
    sources: readonly import('../sources/define.js').SourceDefinition[];
    catalogs: readonly CatalogFixture[];
    lock: SourceLock;
    safetyPolicy?: SafetyPolicy;
  },
): MarketConfig {
  const market = marketFor(key);
  const all = reviewedSourcesOf(input.sources, input.catalogs, input.lock);
  const sources = all.filter((source) => source.market.key === market.key);
  if (sources.length === 0) {
    throw drift(`market ${market.key} has no reviewed sources`);
  }
  const safetyPolicy = input.safetyPolicy ?? REVIEWED_SAFETY_POLICY;
  validateSafetyPolicy(safetyPolicy);
  const marketFields = {
    key: market.key,
    country: market.country,
    region: market.region,
    displayName: market.displayName,
    tz: market.tz,
  };
  const version = input.catalogs[0]?.version ?? '1';
  const catalog = selectCatalog(
    input.catalogs,
    sources.flatMap((source) => source.items.map((item) => item.mpn)),
    version,
  );
  const catalogProjection = normalizeCatalog(catalog);
  const rulesVersion = REVIEWED_RULES_VERSION;
  const adapterBuilds: Record<string, string> = {};
  const sourceMap: Record<string, ReviewedSource> = {};
  const boundaryMap = new Map<string, { boundary: ReviewedBoundary; boundaryDigest: string }>();
  for (const source of sources) {
    const sourceCatalog = selectCatalog(
      input.catalogs,
      source.items.map((item) => item.mpn),
      version,
    );
    const catalogVersion = `${market.key}@${source.release}`;
    boundaryMap.set(
      source.key,
      buildSourceBoundary({
        market: marketFields,
        source,
        safetyPolicy,
        adapterBuild: source.adapterBuild,
        rulesVersion,
        catalogVersion,
        catalog: sourceCatalog,
        listingRows: source.listingRows,
        release: { release: source.release, contractDigest: source.contractDigest },
      }),
    );
    adapterBuilds[source.key] = source.adapterBuild;
    sourceMap[source.key] = source;
  }
  const provisionDigest = marketIdentity(market, safetyPolicy);
  return Object.freeze({
    format: 2 as const,
    marketKey: market.key,
    deploymentKey: market.key,
    market: marketFields,
    currency: market.currency,
    locale: market.locale,
    channel: market.channel,
    catalog,
    catalogProjection,
    rulesVersion,
    adapterBuilds,
    sourceKeys: sources.map((source) => source.key),
    sources: Object.freeze(sourceMap),
    safetyPolicy,
    provisionDigest,
    boundary(sourceKey: string) {
      const found = boundaryMap.get(sourceKey);
      if (!found) throw new Error(`unknown reviewed source: ${sourceKey}`);
      return found;
    },
  });
}

export async function loadMarketConfig(
  key: string,
  options: { safetyPolicy?: SafetyPolicy; lockFile?: string } = {},
): Promise<MarketConfig> {
  const catalogs = readCatalogs();
  const lock = readLock(options.lockFile);
  return buildMarketConfig(key, {
    sources: SOURCES,
    catalogs,
    lock,
    ...(options.safetyPolicy !== undefined ? { safetyPolicy: options.safetyPolicy } : {}),
  });
}
