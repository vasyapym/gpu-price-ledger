import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import type { INestApplication } from '@nestjs/common';
import { syntheticFeedSchema } from '../src/contracts.ts';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { createSessionClock } from '../src/domain/daily-clock.ts';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { seedCatalog } from '../src/domain/catalog.ts';
import { ingestSyntheticFeed } from '../src/domain/ingest.ts';
import { createInitialDatabaseProfileGuard, migrateFixtureDatabase } from '../src/domain/profile-guard.ts';
import { getCoverage, getOffers } from '../src/domain/query.ts';
import { createLiveReadContext, createReadContext } from '../src/domain/read-context.ts';
import { createHttpApp } from '../src/http.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { createFixtureServeApp, type FixtureServeHandle } from '../scripts/lib/fixture-serve.ts';

interface TestOffer {
  seller: { name: string };
  price: { minor: string };
}

interface TestOffersBody {
  asOf: string;
  dataMode: string;
  coverage: {
    asOf: string;
    dataMode: string;
    configuredSources: number;
    publishedSources: number;
    freshSources: number;
    eligibleSellers: number;
  };
  warnings: string[];
  groups: Array<{ offers: TestOffer[] }>;
}

function flatOffers(body: TestOffersBody): TestOffer[] {
  return body.groups.flatMap((group) => group.offers);
}

async function listen(app: INestApplication): Promise<string> {
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  if (!address || typeof address === 'string') throw new Error('could not resolve test HTTP address');
  return `http://127.0.0.1:${address.port}`;
}

test('fixture factory ignores unusable ambient DATABASE_URL; default fixture serve routes show saved-source example data', async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:1/unreachable';
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-serve-fixture-'));
  let handle: FixtureServeHandle | null = null;
  try {
    handle = await createFixtureServeApp({ evidenceDir });
    const url = await listen(handle.app);

    const htmlResponse = await fetch(`${url}/`);
    assert.equal(htmlResponse.status, 200);
    const html = await htmlResponse.text();
    assert.match(html, /Saved-source example/);
    assert.match(html, /data-data-mode="saved-source-example"/);
    assert.match(html, /As of: 2026-12-18T22:30:00\.000Z/);
    assert.match(html, /51 990 ₽/);
    assert.match(html, /52 160 ₽/);
    assert.doesNotMatch(html, /Live observations/);

    const offersResponse = await fetch(
      `${url}/v1/configs/rtx-5060-ti-16gb-gddr7-desktop/offers?market=ru-moscow`,
    );
    assert.equal(offersResponse.status, 200);
    const offers = (await offersResponse.json()) as TestOffersBody;
    assert.equal(offers.dataMode, 'saved-source-example');
    assert.equal(offers.asOf, '2026-12-18T22:30:00.000Z');
    assert.equal(offers.coverage.dataMode, 'saved-source-example');
    assert.equal(offers.coverage.asOf, '2026-12-18T22:30:00.000Z');
    assert.equal(offers.coverage.configuredSources, 2);
    assert.equal(offers.coverage.publishedSources, 2);
    assert.equal(offers.coverage.freshSources, 2);
    assert.equal(offers.coverage.eligibleSellers, 2);
    assert.deepEqual(
      flatOffers(offers).map((offer) => [offer.seller.name, offer.price.minor]),
      [
        ['Regard', '11999000'],
        ['Citilink', '12282000'],
      ],
    );
    assert.ok(offers.warnings.some((warning) => warning.includes('Saved-source example data')));

    const coverageResponse = await fetch(`${url}/v1/coverage?market=ru-moscow`);
    assert.equal(coverageResponse.status, 200);
    const coverage = (await coverageResponse.json()) as TestOffersBody['coverage'];
    assert.deepEqual(coverage, {
      asOf: '2026-12-18T22:30:00.000Z',
      dataMode: 'saved-source-example',
      configuredSources: 2,
      publishedSources: 2,
      freshSources: 2,
      eligibleSellers: 2,
    });
  } finally {
    if (handle) await handle.close();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test('read contract: exact expiry, future verification, late publication, future slot, inactive scope', async () => {
  const fixtureDb = await createFixtureDatabase();
  const db = createDb(fixtureDb.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-clock-contract-'));
  try {
    await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    const catalog = JSON.parse(await readFile(path.resolve('fixtures/synthetic/step2/catalog.json'), 'utf8')) as unknown;
    await seedCatalog(db, catalog as never);
    const feedRaw = await readFile(path.resolve('fixtures/synthetic/step2/feed.json'));
    const feed = syntheticFeedSchema.parse(JSON.parse(feedRaw.toString('utf8')));
    const first = await ingestSyntheticFeed(db, feed, { rawBytes: feedRaw, evidenceDir });
    assert.equal(first.status, 'published');

    // Fixture audit records are inserted with later wall-clock timestamps; frozen reads still see them.
    await sql`update publication set published_at = '2026-12-19T12:00:00.000Z'`.execute(db);
    await sql`update binding set created_at = '2026-12-19T12:00:00.000Z'`.execute(db);

    const syntheticAt22 = createReadContext('2026-12-18T22:00:00.000Z', 'synthetic-example');
    const visible = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: syntheticAt22,
    });
    assert.equal(visible.dataMode, 'synthetic-example');
    assert.equal(visible.asOf, '2026-12-18T22:00:00.000Z');
    assert.equal(flatOffers(visible as unknown as TestOffersBody).length, 2);
    assert.equal(visible.coverage.configuredSources, 1);
    assert.equal(visible.coverage.publishedSources, 1);
    assert.equal(visible.coverage.freshSources, 1);
    assert.equal(visible.coverage.eligibleSellers, 2);
    assert.ok(visible.warnings.includes('Synthetic fixture data — not live market offers.'));

    // A later scheduled slot exists but is excluded at an earlier evaluation time.
    const feedLater = {
      ...feed,
      scheduledFor: '2026-12-18T23:00:00.000Z',
      offers: feed.offers.map((offer, index) => ({
        ...offer,
        price: index === 0 ? '111111.00' : '122222.00',
      })),
    };
    const second = await ingestSyntheticFeed(db, feedLater, {
      rawBytes: Buffer.from(JSON.stringify(feedLater)),
      evidenceDir,
    });
    assert.equal(second.status, 'published');
    const beforeFutureSlot = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T22:05:00.000Z', 'synthetic-example'),
    });
    assert.deepEqual(
      flatOffers(beforeFutureSlot as unknown as TestOffersBody).map((offer) => offer.price.minor),
      ['11999000', '12550000'],
    );
    const atFutureSlot = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T23:00:00.000Z', 'synthetic-example'),
    });
    assert.deepEqual(
      flatOffers(atFutureSlot as unknown as TestOffersBody).map((offer) => offer.price.minor),
      ['11111100', '12222200'],
    );

    // Fixture verifiedAt is 22:00Z; 36h expiry is exactly 2026-12-20T10:00:00.000Z.
    const justBeforeExpiry = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-20T09:59:59.999Z', 'synthetic-example'),
    });
    assert.equal(flatOffers(justBeforeExpiry as unknown as TestOffersBody).length, 2);
    assert.equal(justBeforeExpiry.coverage.freshSources, 1);
    const exactExpiryContext = createReadContext('2026-12-20T10:00:00.000Z', 'synthetic-example');
    const atExpiry = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: exactExpiryContext,
    });
    assert.equal(flatOffers(atExpiry as unknown as TestOffersBody).length, 0);
    assert.equal(atExpiry.coverage.publishedSources, 1);
    assert.equal(atExpiry.coverage.freshSources, 0);
    assert.equal(atExpiry.coverage.eligibleSellers, 0);
    assert.ok(atExpiry.warnings.some((warning) => warning.includes('stale')));
    const coverageAtExpiry = await getCoverage(db, 'ru-moscow', exactExpiryContext);
    assert.deepEqual(coverageAtExpiry, {
      asOf: '2026-12-20T10:00:00.000Z',
      dataMode: 'synthetic-example',
      configuredSources: 1,
      publishedSources: 1,
      freshSources: 0,
      eligibleSellers: 0,
    });

    // Future verification on the latest snapshot must not be treated as fresh.
    await sql`
      update observation
      set verified_at = '2026-12-18T23:05:00.000Z'
      where interpretation_id = (
        select interpretation_id from publication
        where scheduled_for = '2026-12-18T23:00:00.000Z'
      )
    `.execute(db);
    const futureVerified = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T23:00:00.000Z', 'synthetic-example'),
    });
    assert.equal(flatOffers(futureVerified as unknown as TestOffersBody).length, 0);
    assert.equal(futureVerified.coverage.freshSources, 0);
    assert.equal(futureVerified.coverage.eligibleSellers, 0);
    assert.ok(futureVerified.warnings.some((warning) => warning.includes('verified after')));
    const earlierSnapshotStillFresh = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T22:10:00.000Z', 'synthetic-example'),
    });
    assert.deepEqual(
      flatOffers(earlierSnapshotStillFresh as unknown as TestOffersBody).map((offer) => offer.price.minor),
      ['11999000', '12550000'],
    );

    // Inactive scopes are excluded both before active_from and at/after active_until.
    const beforeActive = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T21:59:00.000Z', 'synthetic-example'),
    });
    assert.equal(beforeActive.coverage.configuredSources, 0);
    assert.equal(beforeActive.coverage.publishedSources, 0);
    assert.equal(flatOffers(beforeActive as unknown as TestOffersBody).length, 0);
    await sql`update scope set active_until = '2026-12-18T23:00:00.000Z'`.execute(db);
    const afterActiveUntil = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      readContext: createReadContext('2026-12-18T23:00:00.000Z', 'synthetic-example'),
    });
    assert.equal(afterActiveUntil.coverage.configuredSources, 0);
    assert.equal(afterActiveUntil.coverage.publishedSources, 0);
    assert.equal(afterActiveUntil.coverage.freshSources, 0);
    assert.equal(flatOffers(afterActiveUntil as unknown as TestOffersBody).length, 0);
  } finally {
    await closeDb(db);
    await fixtureDb.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test('fixture app and operational-clock app coexist in one process through real Nest routes; default resolver is live now', async () => {
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-http-isolation-'));
  let handle: FixtureServeHandle | null = null;
  let clockApp: INestApplication | null = null;
  let defaultApp: INestApplication | null = null;
  try {
    handle = await createFixtureServeApp({ evidenceDir, loadSynthetic: true });
    clockApp = await createHttpApp(handle.db, {
      readContextResolver: () => createLiveReadContext(() => new Date('2027-01-01T00:00:00.000Z')),
    });
    defaultApp = await createHttpApp(handle.db);

    const fixtureUrl = await listen(handle.app);
    const clockUrl = await listen(clockApp);
    const defaultUrl = await listen(defaultApp);

    const fixtureResponse = await fetch(
      `${fixtureUrl}/v1/configs/rtx-5060-ti-16gb-gddr7-desktop/offers?market=ru-moscow`,
    );
    const fixtureOffers = (await fixtureResponse.json()) as TestOffersBody;
    assert.equal(fixtureOffers.dataMode, 'synthetic-example');
    assert.equal(fixtureOffers.asOf, '2026-12-18T22:00:00.000Z');
    assert.equal(flatOffers(fixtureOffers).length, 2);
    assert.equal(fixtureOffers.coverage.freshSources, 1);

    const fixtureHtml = await (await fetch(`${fixtureUrl}/`)).text();
    assert.match(fixtureHtml, /Synthetic example/);
    assert.match(fixtureHtml, /data-data-mode="synthetic-example"/);
    assert.match(fixtureHtml, /As of: 2026-12-18T22:00:00\.000Z/);
    assert.match(fixtureHtml, /119 990 ₽/);

    const clockResponse = await fetch(
      `${clockUrl}/v1/configs/rtx-5060-ti-16gb-gddr7-desktop/offers?market=ru-moscow`,
    );
    const clockOffers = (await clockResponse.json()) as TestOffersBody;
    assert.equal(clockOffers.dataMode, 'live');
    assert.equal(clockOffers.asOf, '2027-01-01T00:00:00.000Z');
    assert.equal(clockOffers.coverage.dataMode, 'live');
    assert.equal(clockOffers.coverage.asOf, '2027-01-01T00:00:00.000Z');
    assert.equal(clockOffers.coverage.publishedSources, 1);
    assert.equal(clockOffers.coverage.freshSources, 0);
    assert.equal(flatOffers(clockOffers).length, 0);

    const clockHtml = await (await fetch(`${clockUrl}/`)).text();
    assert.match(clockHtml, /Live observations/);
    assert.match(clockHtml, /data-data-mode="live"/);
    assert.match(clockHtml, /As of: 2027-01-01T00:00:00\.000Z/);

    const fixtureAgain = (await (
      await fetch(`${fixtureUrl}/v1/coverage?market=ru-moscow`)
    ).json()) as TestOffersBody['coverage'];
    assert.equal(fixtureAgain.dataMode, 'synthetic-example');
    assert.equal(fixtureAgain.asOf, '2026-12-18T22:00:00.000Z');
    assert.equal(fixtureAgain.freshSources, 1);

    const beforeRealClock = Date.now();
    const defaultCoverage = (await (
      await fetch(`${defaultUrl}/v1/coverage?market=ru-moscow`)
    ).json()) as TestOffersBody['coverage'];
    const afterRealClock = Date.now();
    assert.equal(defaultCoverage.dataMode, 'live');
    const resolvedAsOf = Date.parse(defaultCoverage.asOf);
    assert.ok(resolvedAsOf >= beforeRealClock - 2000 && resolvedAsOf <= afterRealClock + 2000);
    const defaultHtml = await (await fetch(`${defaultUrl}/`)).text();
    assert.match(defaultHtml, /Live observations/);
    assert.match(defaultHtml, /data-data-mode="live"/);
  } finally {
    if (clockApp) await clockApp.close();
    if (defaultApp) await defaultApp.close();
    if (handle) await handle.close();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test('operational profile guard rejects uninitialized and synthetic fixture databases', async () => {
  const fixtureDb = await createFixtureDatabase();
  const db = createDb(fixtureDb.url);
  const guard = createInitialDatabaseProfileGuard();
  try {
    await assert.rejects(() => guard.assertOperationalDatabase(db), /not initialized/i);
    await assert.rejects(() => createHttpApp(db, { profileGuard: guard }), /not initialized/i);

    await migrateToLatest(db, path.resolve('db/migrations'));
    // A merely migrated empty database is unclassified and is rejected by the live guard.
    await assert.rejects(() => guard.assertOperationalDatabase(db), /unclassified/i);
    await assert.rejects(() => createHttpApp(db, { profileGuard: guard }), /unclassified/i);

    // Explicit provisioning classifies a disposable database as live without seeding fixtures.
    const config = await loadMarketConfig('ru-moscow');
    const provisioned = await runWithWriterSession(
      fixtureDb.url,
      { requireSchema: true, verifyClock: true },
      async (session) =>
        provisionReviewedLedger(
          session,
          { profile: 'live', clock: createSessionClock(session), config },
          { actor: 'test', reason: 'guard test live provision' },
        ),
    );
    assert.equal(provisioned.busy, false);
    await guard.assertOperationalDatabase(db);
    const liveApp = await createHttpApp(db, { profileGuard: guard });
    await liveApp.close();

    await db
      .insertInto('source')
      .values({
        key: 'demo-mall',
        store_name: 'Demo Mall (synthetic fixture)',
        homepage: 'https://demo.example/',
        enabled: true,
      })
      .execute();
    await assert.rejects(() => guard.assertOperationalDatabase(db), /demo-mall|reviewed sources/i);
    await assert.rejects(() => createHttpApp(db, { profileGuard: guard }), /demo-mall|reviewed sources/i);
  } finally {
    await closeDb(db);
    await fixtureDb.stop();
  }
});
