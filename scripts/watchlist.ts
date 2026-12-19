import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.js';
import { getOffers } from '../src/domain/query.js';
import { renderShoppingPage } from '../src/domain/render.js';
import { createFixtureDatabase } from './lib/embedded-db.js';
import { ingestWatchlistFixtures } from './lib/watchlist-ingest.js';

const fixtureDb = await createFixtureDatabase();
const db = createDb(fixtureDb.url);
const evidenceDir = path.resolve('.local/evidence');
const outputDir = path.resolve('.local');

try {
  const applied = await migrateFixtureDatabase(db, path.resolve('db/migrations'));
  const { watchlist, results, readContext } = await ingestWatchlistFixtures(db, evidenceDir);
  const marketKey = watchlist.market.key;
  const configs = [
    {
      slug: 'rtx-3060-12gb-gddr6-desktop',
      board: 'palit-rtx3060-infinity-2-oc-12gb',
    },
    {
      slug: 'rtx-5060-ti-16gb-gddr7-desktop',
      board: 'asus-dual-rtx5060ti-o16g',
    },
    {
      slug: 'rtx-5070-ti-16gb-gddr7-desktop',
      board: 'gigabyte-rtx5070ti-gaming-oc-16gb',
    },
  ];
  const comparisons = [];
  const pages = [];
  for (const config of configs) {
    const configLevel = await getOffers(db, { marketKey, configSlug: config.slug, readContext });
    const exactBoard = await getOffers(db, {
      marketKey,
      configSlug: config.slug,
      boardSlug: config.board,
      readContext,
    });
    const toView = (dto: typeof configLevel) => ({
      comparisonLevel: dto.comparisonLevel,
      dataMode: dto.dataMode,
      asOf: dto.asOf,
      coverage: dto.coverage,
      warnings: dto.warnings,
      offers: dto.groups.flatMap((group) =>
        group.offers.map((offer) => ({
          seller: offer.seller.name,
          store: offer.store.name,
          board: offer.board?.slug ?? null,
          match: offer.match,
          price: offer.price,
          url: offer.url,
          verifiedAt: offer.verifiedAt,
        })),
      ),
    });
    comparisons.push({
      config: config.slug,
      configurationLevel: toView(configLevel),
      exactBoardLevel: {
        board: config.board,
        ...toView(exactBoard),
      },
    });
    const html = renderShoppingPage(configLevel);
    const htmlPath = path.join(outputDir, `watchlist-${config.slug}.html`);
    await mkdir(outputDir, { recursive: true });
    await writeFile(htmlPath, html, 'utf8');
    pages.push({ config: config.slug, htmlPath: path.relative(process.cwd(), htmlPath) });
  }
  console.log(
    JSON.stringify(
      {
        migrationsApplied: applied,
        dataMode: readContext.dataMode,
        asOf: readContext.asOf.toISOString(),
        ingest: results,
        comparisons,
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
