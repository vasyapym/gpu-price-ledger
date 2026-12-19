import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { WatchlistFixture, WatchlistSourceFixture } from '../../src/contracts.ts';
import type { SnapshotCaptureInput, SourceDefinition } from '../../src/domain/source-ingest.ts';
import { SAVED_SOURCE_FIXTURE_VERIFIED_AT } from './fixture-time.ts';

export const CITILINK_FIXTURE_VERIFIED_AT = SAVED_SOURCE_FIXTURE_VERIFIED_AT;

export function citilinkDefinitionFromWatchlist(
  watchlist: WatchlistFixture,
  source: WatchlistSourceFixture,
): SourceDefinition {
  return {
    market: watchlist.market,
    source: {
      key: source.sourceKey,
      storeName: source.storeName,
      homepage: source.homepage,
      enabled: source.enabled,
      policyVersion: source.policyVersion,
      rights: source.rights,
      trustClass: source.trustClass,
    },
    scope: {
      locale: source.locale,
      channel: source.channel,
      assortment: source.assortment,
      boundaryVersion: source.boundaryVersion,
      region: source.region,
    },
  };
}

export async function loadCitilinkFixtureCaptures(
  source: WatchlistSourceFixture,
  pagesDir = path.resolve('fixtures/sources/citilink/pages/2026-12-19'),
): Promise<SnapshotCaptureInput[]> {
  const captures: SnapshotCaptureInput[] = [];
  for (const item of source.items) {
    const bytes = await readFile(path.join(pagesDir, `product-${item.productId}.html`));
    captures.push({
      requestKey: `product:${item.productId}`,
      url: item.url,
      finalUrl: item.url,
      status: 200,
      bytes,
      fetchedAt: CITILINK_FIXTURE_VERIFIED_AT,
      verifiedAt: CITILINK_FIXTURE_VERIFIED_AT,
    });
  }
  return captures;
}
