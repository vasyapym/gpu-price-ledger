import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { ingestSyntheticFeed } from '../src/domain/ingest.js';
import { getOffers } from '../src/domain/query.js';
import { renderShoppingPage } from '../src/domain/render.js';
import { createFixtureDatabase } from './lib/embedded-db.js';
import { resolveSyntheticFixtureReadContext } from './lib/fixture-time.js';

const migrationsDir = path.resolve('db/migrations');
const catalogPath = path.resolve('fixtures/synthetic/step2/catalog.json');
const feedPath = path.resolve('fixtures/synthetic/step2/feed.json');
const evidenceDir = path.resolve('.local/evidence');
const outputHtmlPath = path.resolve('.local/demo-page.html');

const fixtureDb = await createFixtureDatabase();
const db = createDb(fixtureDb.url);

try {
  const applied = await migrateFixtureDatabase(db, migrationsDir);
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as unknown;
  await seedCatalog(db, catalog as never);
  const raw = await readFile(feedPath);
  const feed = JSON.parse(raw.toString('utf8')) as { verifiedAt?: unknown };
  const readContext = resolveSyntheticFixtureReadContext(feed);
  const ingest = await ingestSyntheticFeed(db, feed as never, { rawBytes: raw, evidenceDir });
  const dto = await getOffers(db, {
    marketKey: 'ru-moscow',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
    readContext,
  });
  const html = renderShoppingPage(dto);
  await mkdir(path.dirname(outputHtmlPath), { recursive: true });
  await writeFile(outputHtmlPath, html, 'utf8');
  console.log(
    JSON.stringify(
      {
        migrationsApplied: applied,
        ingest,
        dataMode: dto.dataMode,
        asOf: dto.asOf,
        market: dto.market,
        coverage: dto.coverage,
        warnings: dto.warnings,
        offers: dto.groups.flatMap((group) =>
          group.offers.map((offer) => ({
            seller: offer.seller.name,
            store: offer.store.name,
            price: offer.price,
            url: offer.url,
            verifiedAt: offer.verifiedAt,
          })),
        ),
        htmlPath: '.local/demo-page.html',
      },
      null,
      2,
    ),
  );
} finally {
  await closeDb(db);
  await fixtureDb.stop();
}
