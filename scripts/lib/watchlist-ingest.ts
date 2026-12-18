import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { watchlistSchema, type WatchlistFixture } from '../../src/contracts.ts';
import type { Db } from '../../src/db.ts';
import { seedCatalog } from '../../src/domain/catalog.ts';
import { ingestSourceSnapshot, type SnapshotIngestResult } from '../../src/domain/source-ingest.ts';
import { CitilinkAdapter, citilinkSeeds } from '../../src/sources/citilink/adapter.ts';
import { RegardAdapter, regardSeeds } from '../../src/sources/regard/adapter.ts';
import {
  citilinkDefinitionFromWatchlist,
  loadCitilinkFixtureCaptures,
} from './citilink-captures.ts';
import { loadRegardFixtureCaptures, regardDefinitionFromWatchlist } from './regard-captures.ts';

export const WATCHLIST_FIXTURE_SCHEDULED_FOR = '2026-12-18T22:30:00.000Z';

export async function ingestWatchlistFixtures(
  db: Db,
  evidenceDir: string,
  scheduledFor = WATCHLIST_FIXTURE_SCHEDULED_FOR,
): Promise<{ watchlist: WatchlistFixture; results: Record<string, SnapshotIngestResult> }> {
  const catalog = JSON.parse(await readFile(path.resolve('fixtures/catalog/watchlist-v1.json'), 'utf8')) as unknown;
  await seedCatalog(db, catalog as never);
  const watchlist = watchlistSchema.parse(
    JSON.parse(await readFile(path.resolve('fixtures/watchlist-v1.json'), 'utf8')),
  );
  const results: Record<string, SnapshotIngestResult> = {};

  const regard = watchlist.sources['regard'];
  if (regard) {
    results['regard'] = await ingestSourceSnapshot(db, {
      definition: regardDefinitionFromWatchlist(watchlist, regard),
      scheduledFor,
      adapter: new RegardAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: regardSeeds(regard.items),
      captures: await loadRegardFixtureCaptures(regard),
      evidenceDir,
    });
  }
  const citilink = watchlist.sources['citilink'];
  if (citilink) {
    results['citilink'] = await ingestSourceSnapshot(db, {
      definition: citilinkDefinitionFromWatchlist(watchlist, citilink),
      scheduledFor,
      adapter: new CitilinkAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: citilinkSeeds(citilink.items),
      captures: await loadCitilinkFixtureCaptures(citilink),
      evidenceDir,
    });
  }
  return { watchlist, results };
}
