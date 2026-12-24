import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { watchlistSchema } from '../src/contracts.js';
import { closeDb, createDb } from '../src/db.js';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { readDeploymentCatalog, reviewedDescriptorForMarket } from '../src/domain/reviewed-config.js';
import { getOffers, getOffersWithProvenance } from '../src/domain/query.js';
import { renderShoppingPage } from '../src/domain/render.js';
import { ingestSourceSnapshot } from '../src/domain/source-ingest.js';
import { RegardAdapter, regardSeeds } from '../src/sources/regard/adapter.js';
import { createFixtureDatabase } from './lib/embedded-db.js';
import {
  latestCaptureVerificationTime,
  resolveSavedSourceFixtureReadContext,
} from './lib/fixture-time.js';
import { loadRegardFixtureCaptures, regardDefinitionFromWatchlist } from './lib/regard-captures.js';

const migrationsDir = path.resolve('db/migrations');
const watchlistPath = path.resolve('fixtures/watchlist-v1.json');
const evidenceDir = path.resolve('.local/evidence');
const outputDir = path.resolve('.local');

const fixtureDb = await createFixtureDatabase();
const db = createDb(fixtureDb.url);

try {
  const applied = await migrateFixtureDatabase(db, migrationsDir);
  const catalog = await readDeploymentCatalog(reviewedDescriptorForMarket('ru-moscow'));
  await seedCatalog(db, catalog);
  const watchlist = watchlistSchema.parse(JSON.parse(await readFile(watchlistPath, 'utf8')));
  const regard = watchlist.sources['regard'];
  if (!regard) throw new Error('watchlist-v1.json has no regard source');
  const definition = regardDefinitionFromWatchlist(watchlist, regard);
  const adapter = new RegardAdapter();
  const expectedRequests = regardSeeds(regard.items);
  const captures = await loadRegardFixtureCaptures(regard);
  const scheduledFor = latestCaptureVerificationTime(captures).toISOString();
  const readContext = resolveSavedSourceFixtureReadContext(captures);
  const ingest = await ingestSourceSnapshot(db, {
    definition,
    scheduledFor,
    adapter,
    rulesVersion: '1',
    catalogVersion: '1',
    expectedRequests,
    captures,
    evidenceDir,
  });
  const provenance = await getOffersWithProvenance(db, watchlist.market.key, readContext);
  const pages: Array<{ config: string; htmlPath: string }> = [];
  const configs = [
    'rtx-3060-12gb-gddr6-desktop',
    'rtx-5060-ti-16gb-gddr7-desktop',
    'rtx-5070-ti-16gb-gddr7-desktop',
  ];
  for (const configSlug of configs) {
    const dto = await getOffers(db, { marketKey: watchlist.market.key, configSlug, readContext });
    const html = renderShoppingPage(dto);
    const htmlPath = path.join(outputDir, `regard-${configSlug}.html`);
    await mkdir(outputDir, { recursive: true });
    await writeFile(htmlPath, html, 'utf8');
    pages.push({ config: configSlug, htmlPath: path.relative(process.cwd(), htmlPath) });
  }
  console.log(
    JSON.stringify(
      {
        migrationsApplied: applied,
        dataMode: readContext.dataMode,
        asOf: readContext.asOf.toISOString(),
        ingest,
        provenance,
        pages,
      },
      null,
      2,
    ),
  );
} finally {
  await closeDb(db);
  await fixtureDb.stop();
}
