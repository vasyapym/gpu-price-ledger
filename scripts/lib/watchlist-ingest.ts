import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { watchlistSchema, type WatchlistFixture } from '../../src/contracts.ts';
import type { Db } from '../../src/db.ts';
import { seedCatalog } from '../../src/domain/catalog.ts';
import { readDeploymentCatalog, reviewedDescriptorForMarket } from '../../src/domain/reviewed-config.ts';
import type { ReadContext } from '../../src/domain/read-context.ts';
import { ingestSourceSnapshot, type SnapshotCaptureInput, type SnapshotIngestResult } from '../../src/domain/source-ingest.ts';
import { CitilinkAdapter, citilinkSeeds } from '../../src/sources/citilink/adapter.ts';
import { RegardAdapter, regardSeeds } from '../../src/sources/regard/adapter.ts';
import {
  citilinkDefinitionFromWatchlist,
  loadCitilinkFixtureCaptures,
} from './citilink-captures.ts';
import {
  SAVED_SOURCE_FIXTURE_VERIFIED_AT,
  latestCaptureVerificationTime,
  resolveSavedSourceFixtureReadContext,
} from './fixture-time.ts';
import { loadRegardFixtureCaptures, regardDefinitionFromWatchlist } from './regard-captures.ts';

export const WATCHLIST_FIXTURE_SCHEDULED_FOR = SAVED_SOURCE_FIXTURE_VERIFIED_AT;

export interface WatchlistFixtureIngestResult {
  watchlist: WatchlistFixture;
  results: Record<string, SnapshotIngestResult>;
  readContext: ReadContext;
}

export async function ingestWatchlistFixtures(
  db: Db,
  evidenceDir: string,
  scheduledForOverride?: string,
): Promise<WatchlistFixtureIngestResult> {
  const catalog = await readDeploymentCatalog(reviewedDescriptorForMarket('ru-moscow'));
  await seedCatalog(db, catalog);
  const watchlist = watchlistSchema.parse(
    JSON.parse(await readFile(path.resolve('fixtures/watchlist-v1.json'), 'utf8')),
  );
  const regard = watchlist.sources['regard'];
  const citilink = watchlist.sources['citilink'];
  const regardCaptures = regard ? await loadRegardFixtureCaptures(regard) : null;
  const citilinkCaptures = citilink ? await loadCitilinkFixtureCaptures(citilink) : null;
  const allCaptures: SnapshotCaptureInput[] = [
    ...(regardCaptures ?? []),
    ...(citilinkCaptures ?? []),
  ];
  const readContext = resolveSavedSourceFixtureReadContext(allCaptures);
  const scheduledFor = scheduledForOverride ?? latestCaptureVerificationTime(allCaptures).toISOString();
  const results: Record<string, SnapshotIngestResult> = {};

  if (regard && regardCaptures) {
    results['regard'] = await ingestSourceSnapshot(db, {
      definition: regardDefinitionFromWatchlist(watchlist, regard),
      scheduledFor,
      adapter: new RegardAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: regardSeeds(regard.items),
      captures: regardCaptures,
      evidenceDir,
    });
  }
  if (citilink && citilinkCaptures) {
    results['citilink'] = await ingestSourceSnapshot(db, {
      definition: citilinkDefinitionFromWatchlist(watchlist, citilink),
      scheduledFor,
      adapter: new CitilinkAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: citilinkSeeds(citilink.items),
      captures: citilinkCaptures,
      evidenceDir,
    });
  }
  return { watchlist, results, readContext };
}
