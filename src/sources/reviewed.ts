import { DailyError } from '../domain/errors.js';
import { marketFor, type Market, type MarketKey } from '../markets.js';
import type { CatalogFixture } from '../contracts.js';
import { drift, releasesOf, type SourceRelease } from './contract.js';
import type { AdapterRecipe, SourceDefinition } from './define.js';
import { extendLock, readCatalogs, readLock, type SourceLock } from './lock.js';
import { SOURCES } from './registry.js';
import type { RegionRule } from './region.js';

export interface NormalizedSourceConfig {
  key: string;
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

/** Registry-backed reviewed source: one source definition, its market and its locked contract. */
export interface ReviewedSource extends NormalizedSourceConfig {
  readonly release: number;
  readonly status: SourceDefinition['status'];
  readonly market: Market;
  readonly adapter: AdapterRecipe;
  readonly adapterBuild: string;
  readonly verifyRegion: RegionRule;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly listingRows: boolean;
  readonly contract: SourceRelease['contract'];
  readonly contractDigest: string;
}

export function reviewedSourcesOf(
  sources: readonly SourceDefinition[],
  catalogs: readonly CatalogFixture[],
  lock: SourceLock,
): readonly ReviewedSource[] {
  const releases = releasesOf(sources, catalogs);
  const { lock: resolved, appended } = extendLock(lock, releases);
  if (appended.length > 0) {
    throw drift(`${appended.join(', ')} not locked; run npm run source:lock`);
  }
  const definitions = new Map(sources.map((source) => [source.key, source]));
  return Object.freeze(
    releases.map((release) => {
      const definition = definitions.get(release.key);
      if (!definition) throw drift(`release ${release.key} has no source definition`);
      if (definition.release !== release.release) {
        throw drift(`release ${release.key}@${release.release} differs from source definition`);
      }
      const digest = resolved[`${release.key}@${release.release}`];
      if (digest === undefined) throw drift(`${release.key}@${release.release} is not locked`);
      return toReviewedSource(definition, release, digest);
    }),
  );
}

function toReviewedSource(
  definition: SourceDefinition,
  release: SourceRelease,
  contractDigest: string,
): ReviewedSource {
  const market = marketFor(definition.market);
  const contract = release.contract;
  const source: ReviewedSource = {
    key: definition.key,
    sourceKey: definition.key,
    sellerKey: definition.key,
    storeName: definition.storeName,
    homepage: definition.homepage,
    enabled: definition.status === 'active',
    policyVersion: definition.policy.policyVersion,
    rights: definition.policy.rights,
    trustClass: definition.trustClass,
    locale: market.locale,
    channel: market.channel,
    region: market.region,
    assortment: definition.assortment,
    boundaryVersion: release.release,
    requestContextId: contract.requestContext.id,
    requestHeaders: { ...contract.requestContext.headers },
    items: contract.items.map((item) => ({
      key: `product:${item.productId}`,
      productId: item.productId,
      mpn: item.mpn,
      url: item.url,
      origin: new URL(item.url).origin,
      boardSlug: item.board.slug,
      configSlug: item.board.config.slug,
    })),
    release: release.release,
    status: definition.status,
    market,
    adapter: definition.adapter,
    adapterBuild: contract.adapterBuild,
    verifyRegion: definition.verifyRegion,
    listingRows: definition.adapter.listingRows === true,
    contract,
    contractDigest,
  };
  return Object.freeze(source);
}

let cached: readonly ReviewedSource[] | null = null;

function allReviewedSources(): readonly ReviewedSource[] {
  if (cached === null) cached = reviewedSourcesOf(SOURCES, readCatalogs(), readLock());
  return cached;
}

/** Registry order, all statuses. */
export function sourcesFor(market: MarketKey): readonly ReviewedSource[] {
  return allReviewedSources().filter((source) => source.market.key === market);
}

export function reviewedSource(key: string): ReviewedSource {
  const found = allReviewedSources().find((source) => source.key === key);
  if (!found) throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${key}`);
  return found;
}
