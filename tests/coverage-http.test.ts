import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';
import { closeDb, createDb, type Db } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.ts';
import { createReadContext } from '../src/domain/read-context.ts';
import {
  FIXTURE_READ_PROFILE,
  simulationReadProfile,
  type OperationReport,
} from '../src/domain/operation-coverage.ts';
import { createHttpApp } from '../src/http.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { createFixtureServeApp, type FixtureServeHandle } from '../scripts/lib/fixture-serve.ts';
import { createSimulationScenario } from './helpers/scenario.ts';

async function listen(app: INestApplication): Promise<string> {
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  if (!address || typeof address === 'string') throw new Error('could not resolve test HTTP address');
  return `http://127.0.0.1:${address.port}`;
}

function assertNoStore(response: Response): void {
  assert.equal(response.headers.get('cache-control'), 'no-store');
}

async function errorJson(response: Response): Promise<{ error: { code: string; message: string } }> {
  const body = (await response.json()) as { error: { code: string; message: string } };
  assert.equal(typeof body.error.code, 'string');
  assert.equal(typeof body.error.message, 'string');
  return body;
}

test('fixture saved-source HTTP: /coverage, operator JSON, /health and strict query validation', async () => {
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-coverage-http-'));
  let handle: FixtureServeHandle | null = null;
  try {
    handle = await createFixtureServeApp({ evidenceDir });
    const url = await listen(handle.app);

    const operationResponse = await fetch(`${url}/v1/operation/coverage?market=ru-moscow`);
    assert.equal(operationResponse.status, 200);
    assert.match(operationResponse.headers.get('content-type') ?? '', /application\/json/);
    assertNoStore(operationResponse);
    const report = (await operationResponse.json()) as OperationReport;
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.ledgerMode, 'fixture');
    assert.equal(report.dataMode, 'saved-source-example');
    assert.equal(report.scheduleMode, 'fixture-no-schedule');
    assert.equal(report.asOf, '2026-12-18T22:30:00.000Z');
    assert.equal(report.localToday, '2026-12-19');
    assert.equal(report.market.key, 'ru-moscow');
    assert.deepEqual(report.slots, []);
    assert.deepEqual(report.today.slots, []);
    assert.equal(report.selected.expectedClosedSlots, 0);
    assert.equal(report.selected.publicationRateBps, null);
    assert.equal(report.rolling30.targetState, 'not-measured');
    assert.equal(report.rolling30.fullWindow, false);
    assert.equal(report.outstandingReviews.total, 0);
    assert.deepEqual(report.outstandingReviews.items, []);
    assert.equal(report.outstandingReviews.hasMore, false);
    assert.ok(report.notices.some((notice) => /no live schedule/i.test(notice.label)));
    assert.ok(report.notices.some((notice) => /Saved-source example/i.test(notice.label)));
    assert.equal(report.shopping.denominator, 'market-active-enabled-sources');
    assert.deepEqual(report.shopping.coverage, {
      asOf: '2026-12-18T22:30:00.000Z',
      dataMode: 'saved-source-example',
      configuredSources: 2,
      publishedSources: 2,
      freshSources: 2,
      eligibleSellers: 2,
    });
    assert.equal(report.shopping.verifiedSources, 2);
    assert.equal(report.shopping.fullyVerifiedSources, 2);
    assert.equal(report.shopping.sources.length, 2);
    for (const source of report.shopping.sources) {
      assert.equal(source.active, true);
      assert.equal(source.enabledNow, true);
      assert.equal(source.originStopNow, null);
      assert.equal(source.originStopReason, null);
      assert.equal(source.totalObservations, 3);
      assert.equal(source.freshObservations, 3);
      assert.equal(source.coverageState, 'all');
      assert.deepEqual(source.todayScopeIds, []);
      assert.ok(source.nextEligibleExpiryAt);
      assert.ok(source.lastPriceVerifiedAt);
      assert.ok(source.snapshots.length >= 1);
    }
    const serialized = JSON.stringify(report);
    for (const forbidden of [
      'quality_report',
      'hardReasons',
      'holdReasons',
      'manifest',
      'stage_evidence',
      'evidenceDir',
      'postgres://',
      'provisionDigest',
      'ledger_id',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `operator JSON leaked ${forbidden}`);
    }

    const coverageResponse = await fetch(`${url}/v1/coverage?market=ru-moscow`);
    assert.equal(coverageResponse.status, 200);
    assertNoStore(coverageResponse);
    assert.deepEqual(await coverageResponse.json(), report.shopping.coverage);

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200);
    assertNoStore(health);
    assert.deepEqual(await health.json(), { status: 'ready', database: 'ready' });

    const htmlResponse = await fetch(`${url}/coverage?market=ru-moscow`);
    assert.equal(htmlResponse.status, 200);
    assert.match(htmlResponse.headers.get('content-type') ?? '', /text\/html/);
    assertNoStore(htmlResponse);
    const html = await htmlResponse.text();
    assert.match(html, /GPU Price Ledger — Coverage/);
    assert.match(html, /Can I trust today’s comparison\?/);
    assert.match(html, /Saved-source example/);
    assert.match(html, /no live schedule/i);
    assert.match(html, /No live operational schedule/);
    assert.match(html, /<table class="sources">/);
    assert.match(html, /datetime="2026-12-18T22:30:00\.000Z"/);
    assert.match(html, /<a href="\/\?market=ru-moscow">/);
    assert.doesNotMatch(html, /Date-by-source grid/);
    assert.doesNotMatch(html, /Rolling 30:/);
    assert.doesNotMatch(html, /data-window=/);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /http-equiv="refresh"/i);

    const homeHtml = await (await fetch(`${url}/`)).text();
    assert.match(homeHtml, /Saved-source example/);
    assert.match(homeHtml, /href="\/coverage\?market=ru-moscow"/);
    assert.match(homeHtml, /Market: 2 enabled sources, 2 with an accepted snapshot/);

    // Strict query validation before any DB access; no reflected raw input.
    const duplicateHtml = await fetch(`${url}/coverage?market=ru-moscow&market=ru-moscow`);
    assert.equal(duplicateHtml.status, 400);
    assert.match(duplicateHtml.headers.get('content-type') ?? '', /text\/html/);
    assertNoStore(duplicateHtml);
    assert.match(await duplicateHtml.text(), /Invalid query/);

    const duplicateJson = await fetch(
      `${url}/v1/operation/coverage?market=ru-moscow&market=ru-moscow`,
    );
    assert.equal(duplicateJson.status, 400);
    assertNoStore(duplicateJson);
    assert.deepEqual(await duplicateJson.json(), {
      error: { code: 'INVALID_QUERY', message: 'Invalid query' },
    });

    for (const badPath of [
      '/coverage?market[]=ru-moscow',
      '/coverage?market%5B%5D=ru-moscow',
      '/coverage?asOf=2031-01-01T00:00:00.000Z',
      '/v1/operation/coverage?origin=simulation',
      '/v1/operation/coverage?profile=simulation',
      '/v1/operation/coverage?dataMode=live',
      '/v1/operation/coverage?freshnessHours=1',
      '/v1/configs/rtx-5060-ti-16gb-gddr7-desktop/offers?asOf=2031-01-01T00:00:00Z',
      '/v1/coverage?market=ru-moscow&asOf=x',
      '/?market=ru-moscow&config=rtx-5060-ti-16gb-gddr7-desktop&dataMode=synthetic-example',
      '/v1/markets?x=1',
      '/v1/configs?x=1',
      '/health?x=1',
      '/coverage?market=bad%2Fslash',
      '/coverage?market=bad%00value',
      '/v1/configs/bad%20slug/offers',
    ]) {
      const response = await fetch(`${url}${badPath}`);
      assert.equal(response.status, 400, `expected 400 for ${badPath}`);
      assertNoStore(response);
      if ((response.headers.get('content-type') ?? '').includes('json')) {
        const body = await errorJson(response);
        assert.equal(body.error.code, 'INVALID_QUERY');
        assert.doesNotMatch(body.error.message, /bad|slash|2031|simulation|asOf|x=/);
      } else {
        const body = await response.text();
        assert.doesNotMatch(body, /bad|slash|2031|simulation|asOf|x=/);
      }
    }

    const invalidDate = await fetch(`${url}/v1/operation/coverage?from=2031-02-29&to=2031-03-01`);
    assert.equal(invalidDate.status, 400);
    assert.deepEqual(await invalidDate.json(), {
      error: { code: 'INVALID_DATE', message: 'Invalid date' },
    });
    const invalidRange = await fetch(
      `${url}/v1/operation/coverage?from=2031-02-05&to=2031-03-08`,
    );
    assert.equal(invalidRange.status, 400);
    assert.deepEqual(await invalidRange.json(), {
      error: { code: 'INVALID_RANGE', message: 'Invalid range' },
    });
    const missingBound = await fetch(`${url}/v1/operation/coverage?from=2031-03-01`);
    assert.equal(missingBound.status, 400);
    assert.equal((await errorJson(missingBound)).error.code, 'INVALID_RANGE');
    const futureBeyond = await fetch(
      `${url}/v1/operation/coverage?from=2026-12-20&to=2026-12-22`,
    );
    assert.equal(futureBeyond.status, 400);
    assert.equal((await errorJson(futureBeyond)).error.code, 'INVALID_RANGE');
    const reversed = await fetch(
      `${url}/v1/operation/coverage?from=2026-12-20&to=2026-12-18`,
    );
    assert.equal(reversed.status, 400);

    const unknownMarket = await fetch(
      `${url}/v1/operation/coverage?market=unknown-market&from=2026-12-01&to=2026-12-02`,
    );
    assert.equal(unknownMarket.status, 404);
    assert.deepEqual(await unknownMarket.json(), {
      error: { code: 'MARKET_NOT_FOUND', message: 'Market not found' },
    });
    const unknownMarketHtml = await fetch(`${url}/coverage?market=unknown-market`);
    assert.equal(unknownMarketHtml.status, 404);
    assert.match(unknownMarketHtml.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await unknownMarketHtml.text(), /Market not found/);

    const postResponse = await fetch(`${url}/coverage`, { method: 'POST' });
    assert.notEqual(postResponse.status, 200);
    assertNoStore(postResponse);
  } finally {
    if (handle) await handle.close();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test('synthetic fixture HTTP stays schedule-free and labelled', async () => {
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-coverage-synthetic-'));
  let handle: FixtureServeHandle | null = null;
  try {
    handle = await createFixtureServeApp({ evidenceDir, loadSynthetic: true });
    const url = await listen(handle.app);
    const report = (await (
      await fetch(`${url}/v1/operation/coverage?market=ru-moscow`)
    ).json()) as OperationReport;
    assert.equal(report.ledgerMode, 'fixture');
    assert.equal(report.dataMode, 'synthetic-example');
    assert.equal(report.scheduleMode, 'fixture-no-schedule');
    assert.equal(report.asOf, '2026-12-18T22:00:00.000Z');
    assert.deepEqual(report.slots, []);
    assert.equal(report.rolling30.targetState, 'not-measured');
    assert.ok(report.notices.some((notice) => /Synthetic example/i.test(notice.label)));
    const html = await (await fetch(`${url}/coverage?market=ru-moscow`)).text();
    assert.match(html, /Synthetic example/);
    assert.match(html, /no live schedule/i);
    assert.doesNotMatch(html, /Data-by-source|Date-by-source grid/);
    assert.doesNotMatch(html, /<script/i);
    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200);
  } finally {
    if (handle) await handle.close();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});

test('simulation HTTP app reports deterministic asOf, schedule grid, holds and closed totals', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T05:00:00.000Z' });
  let app: INestApplication | null = null;
  try {
    await scenario.enroll('2031-03-01');
    scenario.setClock('2031-03-01T06:05:00.000Z');
    const collected = await scenario.collect();
    const bySource = new Map(collected.results.map((row) => [row.sourceKey, row]));
    let evaluation = '2031-03-01T06:30:00.000Z';
    app = await createHttpApp(scenario.db, {
      ledgerProfile: simulationReadProfile(),
      readContextResolver: () => createReadContext(evaluation, 'live'),
    });
    const url = await listen(app);
    const query = 'market=ru-moscow&from=2031-03-01&to=2031-03-02';
    const openResponse = await fetch(`${url}/v1/operation/coverage?${query}`);
    assert.equal(openResponse.status, 200);
    assertNoStore(openResponse);
    const openReport = (await openResponse.json()) as OperationReport;
    assert.equal(openReport.ledgerMode, 'simulation');
    assert.equal(openReport.asOf, '2031-03-01T06:30:00.000Z');
    assert.equal(openReport.scheduleMode, 'enrolled');
    assert.equal(openReport.slots.length, 2);
    assert.equal(openReport.today.slots.length, 2);
    assert.equal(openReport.selected.expectedClosedSlots, 0);
    assert.equal(openReport.selected.publicationRateBps, null);
    assert.equal(openReport.rolling30.targetState, 'not-measured');
    assert.equal(openReport.outstandingReviews.total, 2);
    assert.equal(openReport.outstandingReviews.hasMore, false);

    const openHtml = await (await fetch(`${url}/coverage?${query}`)).text();
    assert.match(openHtml, /Simulation — test calendar, not live observations/);
    assert.match(openHtml, /data-ledger-mode="simulation"/);
    assert.doesNotMatch(openHtml, /data-data-mode="live"/);
    assert.doesNotMatch(openHtml, /<script/i);
    assert.match(openHtml, /Can I trust today’s comparison\?/);
    assert.match(openHtml, /95% on-time publication over the last 30 closed Moscow dates/);
    assert.match(openHtml, /B 0\/0 \(not measured\)/);
    assert.match(openHtml, /date-by-source grid/i);
    assert.match(openHtml, /data-window="open"/);
    assert.match(openHtml, /No slot enrolled today|Today — open\/upcoming/);
    assert.match(openHtml, /Awaiting review/);

    scenario.setClock('2031-03-01T06:10:00.000Z');
    assert.equal((await scenario.approve(bySource.get('regard')!.interpretationId!)).status, 'published');
    assert.equal((await scenario.approve(bySource.get('citilink')!.interpretationId!)).status, 'published');
    evaluation = '2031-03-01T21:00:00.000Z';
    const closedResponse = await fetch(`${url}/v1/operation/coverage?${query}`);
    assert.equal(closedResponse.status, 200);
    assertNoStore(closedResponse);
    const closedReport = (await closedResponse.json()) as OperationReport;
    assert.equal(closedReport.ledgerMode, 'simulation');
    assert.equal(closedReport.asOf, '2031-03-01T21:00:00.000Z');
    assert.equal(closedReport.localToday, '2031-03-02');
    assert.equal(closedReport.selected.expectedClosedSlots, 2);
    assert.equal(closedReport.selected.completeAcquisitions, 2);
    assert.equal(closedReport.selected.onTimePublications, 2);
    assert.equal(closedReport.selected.acceptedHistory, 2);
    assert.equal(closedReport.selected.publicationRateBps, 10000);
    assert.equal(closedReport.rolling30.coveredDateCount, 1);
    assert.equal(closedReport.rolling30.targetState, 'partial');
    assert.equal(closedReport.today.slots.length, 2);
    assert.equal(closedReport.outstandingReviews.total, 0);

    const closedHtml = await (await fetch(`${url}/coverage?${query}`)).text();
    assert.match(closedHtml, /Simulation — test calendar, not live observations/);
    assert.match(closedHtml, /B 2\/2 \(100\.00%\)/);
    assert.match(closedHtml, /data-window="closed"/);
    assert.match(closedHtml, /data-publication="on-time"/);
    assert.match(closedHtml, /Published on time/);
    assert.match(closedHtml, /Today — 2031-03-02/);
    assert.match(closedHtml, /No live observations|Simulation/);
    assert.doesNotMatch(closedHtml, /Live observations/);

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ready', database: 'ready' });
  } finally {
    if (app) await app.close();
    await scenario.cleanup();
  }
});

test('readiness and read routes fail closed with safe 503 payloads when the database is unavailable', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  let app: INestApplication | null = null;
  try {
    await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    app = await createHttpApp(db, {
      ledgerProfile: FIXTURE_READ_PROFILE,
      readContextResolver: () => createReadContext('2026-12-18T22:30:00.000Z', 'live'),
    });
    const url = await listen(app);
    assert.equal((await fetch(`${url}/health`)).status, 200);
    await target.stop();
    // A closed database never becomes a fake healthy result or fixture fallback.
    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    assertNoStore(health);
    assert.deepEqual(await health.json(), { status: 'unavailable', database: 'unavailable' });
    for (const endpoint of [
      '/v1/coverage?market=ru-moscow',
      '/v1/operation/coverage?market=ru-moscow',
    ]) {
      const response = await fetch(`${url}${endpoint}`);
      assert.equal(response.status, 503, endpoint);
      assertNoStore(response);
      const body = (await response.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'READ_UNAVAILABLE');
      assert.equal(body.error.message, 'Ledger temporarily unavailable');
      const text = JSON.stringify(body);
      assert.doesNotMatch(text, /ECONN|postgres:\/\/|password|127\.0\.0\.1|null/i);
    }
    const html = await fetch(`${url}/coverage?market=ru-moscow`);
    assert.equal(html.status, 503);
    assertNoStore(html);
    assert.match(html.headers.get('content-type') ?? '', /text\/html/);
    const htmlText = await html.text();
    assert.match(htmlText, /Ledger temporarily unavailable/);
    assert.doesNotMatch(htmlText, /ECONN|postgres:\/\/|password|127\.0\.0\.1|stack/i);
  } finally {
    if (app) await app.close();
    await closeDb(db);
    // The embedded target may already be stopped by the test; stop is idempotent.
    await target.stop().catch(() => {});
  }
});

test('a v1-classified database is refused by the direct profile readers', async () => {
  const migrations = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-v1-http-'));
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  let app: INestApplication | null = null;
  try {
    for (const name of ['0001_init.sql', '0002_daily_ledger.sql', '0003_live_watchlist.sql']) {
      await writeFile(path.join(migrations, name), await readFile(path.resolve('db/migrations', name), 'utf8'));
    }
    await migrateToLatest(db, migrations);
    await sql`
      update ledger_identity set profile = 'fixture', initialized_at = now(), initialized_by = 'test' where singleton
    `.execute(db);
    app = await createHttpApp(db, {
      ledgerProfile: FIXTURE_READ_PROFILE,
      readContextResolver: () => createReadContext('2026-12-18T22:30:00.000Z', 'live'),
    });
    const url = await listen(app);
    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    assertNoStore(health);
    assert.deepEqual(await health.json(), { status: 'unavailable', database: 'unavailable' });
    for (const endpoint of ['/v1/operation/coverage?market=ru-moscow']) {
      const response = await fetch(`${url}${endpoint}`);
      assert.equal(response.status, 503, endpoint);
      assertNoStore(response);
      const body = await errorJson(response);
      assert.equal(body.error.code, 'READ_UNAVAILABLE');
    }
  } finally {
    if (app) await app.close();
    await closeDb(db);
    await target.stop();
    await rm(migrations, { recursive: true, force: true });
  }
});
