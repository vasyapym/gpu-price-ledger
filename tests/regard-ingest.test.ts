import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { watchlistSchema } from '../src/contracts.ts';
import { closeDb, createDb } from '../src/db.ts';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.ts';
import { readDeploymentCatalog, reviewedDescriptorForMarket } from '../src/domain/reviewed-config.ts';
import type { Adapter } from '../src/domain/adapter.ts';
import { seedCatalog } from '../src/domain/catalog.ts';
import { getOffers, getOffersWithProvenance } from '../src/domain/query.ts';
import { ingestSourceSnapshot, replaySourceInterpretation } from '../src/domain/source-ingest.ts';
import { RegardAdapter, regardSeeds } from '../src/sources/regard/adapter.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { loadRegardFixtureCaptures, regardDefinitionFromWatchlist } from '../scripts/lib/regard-captures.ts';

test('Regard real adapter: complete snapshot, provenance, idempotency, isolation, replay', async () => {
  const localDb = await createFixtureDatabase();
  const db = createDb(localDb.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-regard-evidence-'));
  try {
    await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    const catalog = await readDeploymentCatalog(reviewedDescriptorForMarket('ru-moscow'));
    await seedCatalog(db, catalog as never);
    const watchlist = watchlistSchema.parse(
      JSON.parse(await readFile(path.resolve('fixtures/watchlist-v1.json'), 'utf8')),
    );
    const regard = watchlist.sources['regard'];
    assert.ok(regard);
    const definition = regardDefinitionFromWatchlist(watchlist, regard);
    const adapter = new RegardAdapter();
    const expectedRequests = regardSeeds(regard.items);
    const captures = await loadRegardFixtureCaptures(regard);
    const scheduledFor = '2026-12-18T22:30:00.000Z';

    const first = await ingestSourceSnapshot(db, {
      definition,
      scheduledFor,
      adapter,
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests,
      captures,
      evidenceDir,
    });
    assert.equal(first.status, 'published');
    assert.equal(first.offersAccepted, 3);
    assert.equal(first.offersReview, 0);
    assert.equal(first.offersExcluded, 0);
    assert.deepEqual(first.issues, []);
    assert.ok(first.publicationId);

    const offer3060 = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-18T22:35:00.000Z',
    });
    assert.equal(offer3060.comparisonLevel, 'config');
    assert.deepEqual(offer3060.warnings, []);
    const flat3060 = offer3060.groups.flatMap((group) => group.offers);
    assert.equal(flat3060.length, 1);
    assert.equal(flat3060[0]?.price.minor, '5199000');
    assert.equal(flat3060[0]?.seller.name, 'Regard');
    assert.equal(flat3060[0]?.board?.slug, 'palit-rtx3060-infinity-2-oc-12gb');
    assert.equal(
      flat3060[0]?.url,
      'https://www.regard.ru/product/795365/videokarta-nvidia-geforce-rtx-3060-palit-infinity-2-oc-12gb-ne63060u19k9-pg190l',
    );

    const provenance = await getOffersWithProvenance(db, 'ru-moscow');
    assert.equal(provenance.length, 3);
    assert.deepEqual(
      provenance.map((row) => [row.configSlug, row.priceMinor]),
      [
        ['rtx-3060-12gb-gddr6-desktop', '5199000'],
        ['rtx-5060-ti-16gb-gddr7-desktop', '11999000'],
        ['rtx-5070-ti-16gb-gddr7-desktop', '21999000'],
      ],
    );
    const expectedHash3060 = createHash('sha256')
      .update(await readFile(path.resolve('fixtures/sources/regard/pages/2026-12-19/product-795365.html')))
      .digest('hex');
    const prov3060 = provenance.find((row) => row.configSlug === 'rtx-3060-12gb-gddr6-desktop');
    assert.ok(prov3060);
    assert.equal(prov3060.adapterBuild, 'regard@1.0.0');
    assert.equal(prov3060.captureRequestKey, 'product:795365');
    assert.equal(prov3060.bodyHash, expectedHash3060);
    assert.equal(prov3060.locator, 'jsonld:Product');
    assert.equal(prov3060.verifiedAt, scheduledFor);
    assert.equal(prov3060.sellerName, 'Regard');
    assert.equal(prov3060.storeName, 'Регард');

    const countsAfterFirst = await sql<{ observations: string; publications: string }>`
      select (select count(*) from observation)::text as observations,
             (select count(*) from publication)::text as publications
    `.execute(db);
    assert.equal(countsAfterFirst.rows[0]?.observations, '3');
    assert.equal(countsAfterFirst.rows[0]?.publications, '1');

    // Idempotent rerun: same captures, slot and rules.
    const second = await ingestSourceSnapshot(db, {
      definition,
      scheduledFor,
      adapter,
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests,
      captures,
      evidenceDir,
    });
    assert.equal(second.status, 'already_published');
    assert.equal(second.publicationId, first.publicationId);
    const countsAfterSecond = await sql<{ observations: string; publications: string }>`
      select (select count(*) from observation)::text as observations,
             (select count(*) from publication)::text as publications
    `.execute(db);
    assert.equal(countsAfterSecond.rows[0]?.observations, '3');
    assert.equal(countsAfterSecond.rows[0]?.publications, '1');

    // Partial-run isolation: missing one watchlist capture must not publish or clear the previous snapshot.
    const partial = await ingestSourceSnapshot(db, {
      definition,
      scheduledFor: '2026-12-18T23:00:00.000Z',
      adapter,
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests,
      captures: captures.slice(0, 2),
      evidenceDir,
    });
    assert.equal(partial.status, 'quarantined');
    assert.equal(partial.publicationId, null);
    assert.ok(partial.issues.some((issue) => issue.code === 'MISSING_REQUEST'));

    // Broken parser cannot clear the published market either.
    const broken = await ingestSourceSnapshot(db, {
      definition,
      scheduledFor: '2026-12-18T23:10:00.000Z',
      adapter,
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests,
      captures: captures.map((capture) => ({
        ...capture,
        bytes: Buffer.from('<html><body>layout changed / challenge</body></html>'),
      })),
      evidenceDir,
    });
    assert.equal(broken.status, 'quarantined');
    assert.equal(broken.publicationId, null);
    assert.ok(broken.issues.some((issue) => issue.code === 'NO_PRODUCT_JSONLD'));

    const afterBroken = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-18T22:35:00.000Z',
    });
    assert.equal(afterBroken.groups.flatMap((group) => group.offers).length, 1);
    const countsAfterBroken = await sql<{ observations: string; publications: string }>`
      select (select count(*) from observation)::text as observations,
             (select count(*) from publication)::text as publications
    `.execute(db);
    assert.equal(countsAfterBroken.rows[0]?.observations, '3');
    assert.equal(countsAfterBroken.rows[0]?.publications, '1');

    // Correction replay over the original captures: corrected price, same verification time, old publication superseded.
    const baseAdapter = new RegardAdapter('1.0.1');
    const correctedAdapter: Adapter = {
      key: 'regard',
      version: '1.0.1',
      decode(scope, capture) {
        const page = baseAdapter.decode(scope, capture);
        return {
          ...page,
          rows: page.rows.map((row) =>
            row.itemKey === '795365' && row.price === '51990.00' ? { ...row, price: '52990.00' } : row,
          ),
        };
      },
    };
    const replay = await replaySourceInterpretation(db, {
      priorInterpretationId: first.interpretationId ?? '',
      adapter: correctedAdapter,
      adapterBuild: 'regard@1.0.1-replay-test',
      rulesVersion: '1',
      catalogVersion: '1',
      evidenceDir,
    });
    assert.equal(replay.status, 'published');
    assert.equal(replay.supersededPublicationId, first.publicationId);
    assert.ok(replay.publicationId && replay.publicationId !== first.publicationId);

    const afterReplay = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-18T22:35:00.000Z',
    });
    const flatAfterReplay = afterReplay.groups.flatMap((group) => group.offers);
    assert.equal(flatAfterReplay[0]?.price.minor, '5299000');
    assert.equal(flatAfterReplay[0]?.verifiedAt, scheduledFor);
    const activePublications = await sql<{ count: string; oldSuperseded: string | null }>`
      select
        (select count(*) from publication where superseded_at is null)::text as count,
        (select superseded_at::text from publication where id = ${first.publicationId}) as "oldSuperseded"
    `.execute(db);
    assert.equal(activePublications.rows[0]?.count, '1');
    assert.ok(activePublications.rows[0]?.oldSuperseded !== null);
    const observationCount = await sql<{ count: string }>`select count(*)::text as count from observation`.execute(db);
    assert.equal(observationCount.rows[0]?.count, '6');
    const provenanceAfterReplay = await getOffersWithProvenance(db, 'ru-moscow');
    const provReplay = provenanceAfterReplay.find((row) => row.configSlug === 'rtx-3060-12gb-gddr6-desktop');
    assert.equal(provReplay?.adapterBuild, 'regard@1.0.1-replay-test');
    assert.equal(provReplay?.bodyHash, expectedHash3060);
    assert.equal(provReplay?.verifiedAt, scheduledFor);

    // Frozen asOf does not reconstruct transaction time: later published_at/superseded_at records still use the current authoritative publication.
    await sql`
      update publication set published_at = '2027-01-01T00:00:00.000Z'
      where id = ${replay.publicationId}
    `.execute(db);
    await sql`
      update publication set superseded_at = '2027-01-02T00:00:00.000Z'
      where id = ${first.publicationId}
    `.execute(db);
    await sql`update binding set created_at = '2027-01-01T00:00:00.000Z'`.execute(db);
    const frozenAfterReplay = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-18T22:35:00.000Z',
    });
    assert.equal(
      frozenAfterReplay.groups.flatMap((group) => group.offers)[0]?.price.minor,
      '5299000',
    );
  } finally {
    await closeDb(db);
    await localDb.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
