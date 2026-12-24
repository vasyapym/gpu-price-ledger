import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.ts';
import { seedCatalog } from '../src/domain/catalog.ts';
import { ingestSyntheticFeed } from '../src/domain/ingest.ts';
import { getOffers } from '../src/domain/query.ts';
import { renderShoppingPage } from '../src/domain/render.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

test('synthetic feed -> one config -> two merchant offers -> PostgreSQL -> shopping page', async () => {
  const localDb = await createFixtureDatabase();
  const db = createDb(localDb.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-evidence-'));
  try {
    const applied = await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    assert.deepEqual(applied, ['0001_init.sql', '0002_daily_ledger.sql', '0003_live_watchlist.sql', '0004_source_release.sql']);

    const catalogRaw = await readFile(path.resolve('fixtures/synthetic/step2/catalog.json'), 'utf8');
    await seedCatalog(db, JSON.parse(catalogRaw) as never);

    const feedRaw = await readFile(path.resolve('fixtures/synthetic/step2/feed.json'));
    const feed = JSON.parse(feedRaw.toString('utf8')) as never;
    const first = await ingestSyntheticFeed(db, feed, { rawBytes: feedRaw, evidenceDir });
    assert.equal(first.status, 'published');
    assert.equal(first.offersAccepted, 2);
    assert.equal(first.offersReview, 0);
    assert.equal(first.offersExcluded, 0);

    const dto = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-18T22:05:00.000Z',
    });
    assert.equal(dto.market.key, 'ru-moscow');
    assert.equal(dto.comparisonLevel, 'config');
    assert.equal(dto.coverage.eligibleSellers, 2);
    assert.deepEqual(dto.warnings, ['Synthetic fixture data — not live market offers.']);
    const offers = dto.groups.flatMap((group) => group.offers);
    assert.equal(offers.length, 2);
    assert.equal(offers[0]?.seller.name, 'Demo Store A');
    assert.equal(offers[0]?.price.minor, '11999000');
    assert.equal(offers[0]?.price.currency, 'RUB');
    assert.equal(offers[1]?.seller.name, 'Demo Store B');
    assert.equal(offers[1]?.price.minor, '12550000');
    assert.equal(offers[0]?.url, 'https://demo.example/store-a/asus-dual-rtx5060ti-o16g');

    const html = renderShoppingPage(dto);
    assert.match(html, /Demo Store A/);
    assert.match(html, /Demo Store B/);
    assert.match(html, /119 990 ₽/);
    assert.match(html, /125 500 ₽/);
    assert.match(html, /Synthetic fixture data/);
    assert.match(html, /rel="nofollow noopener"/);
    assert.match(html, /https:\/\/demo\.example\/store-a\/asus-dual-rtx5060ti-o16g/);

    // Snapshot ledger shape: immutable observations + publication pointer, no mutable current_offer table.
    const counts = await sql<{ observations: string; publications: string; legacy: string | null }>`
      select
        (select count(*) from observation)::text as observations,
        (select count(*) from publication)::text as publications,
        to_regclass('public.current_offer')::text as legacy
    `.execute(db);
    assert.equal(counts.rows[0]?.observations, '2');
    assert.equal(counts.rows[0]?.publications, '1');
    assert.equal(counts.rows[0]?.legacy, null);

    // Repeated ingestion of the same feed/slot is idempotent.
    const second = await ingestSyntheticFeed(db, feed, { rawBytes: feedRaw, evidenceDir });
    assert.equal(second.status, 'already_published');
    const dtoAgain = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-18T22:05:00.000Z',
    });
    assert.equal(dtoAgain.groups.flatMap((group) => group.offers).length, 2);
  } finally {
    await closeDb(db);
    await localDb.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
