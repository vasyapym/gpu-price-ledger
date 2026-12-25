import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb, type Db } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { DailyError } from '../src/domain/errors.ts';
import { createSessionClock, type DailyContext } from '../src/domain/daily-clock.ts';
import { collectDailyCurrentDay } from '../src/domain/daily-collect.ts';
import { inspectInterpretation, reviewInterpretation } from '../src/domain/daily-review.ts';
import { enrollSources, provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { buildMarketConfig, loadMarketConfig, marketIdentity, type MarketConfig } from '../src/domain/market-config.ts';
import { publishTx } from '../src/domain/publication.ts';
import { createInitialDatabaseProfileGuard, getLedgerIdentity } from '../src/domain/profile-guard.ts';
import { releaseStopTx } from '../src/domain/source-release.ts';
import { ScriptedAcquisition, SimulationClock, responseBytes } from '../src/domain/daily-simulation.ts';
import { REVIEWED_SAFETY_POLICY } from '../src/domain/reviewed-config.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { marketFor } from '../src/markets.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { readCatalogs, readLock, type SourceLock } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { fixturePageBytes } from './helpers/scenario.ts';
import { usFixtureBytes } from './helpers/us-scenario.ts';
import { withFixtureTriggersDisabled } from './helpers/projection-fixture.ts';

function bumpedConfig(marketKey: 'ru-moscow' | 'us-online', key: string, release: number): MarketConfig {
  const catalogs = readCatalogs();
  const sources = SOURCES.map((source) => (source.key === key ? { ...source, release } : source));
  const lock: Record<string, string> = { ...readLock() };
  const digest = releasesOf(sources, catalogs).find((item) => item.key === key && item.release === release)!.contractDigest;
  lock[`${key}@${release}`] = digest;
  return buildMarketConfig(marketKey, { sources, catalogs, lock });
}

async function marketFixtureBytes(marketKey: 'ru-moscow' | 'us-online', productId: string): Promise<Uint8Array> {
  if (marketKey === 'us-online') return usFixtureBytes(productId);
  if (productId === '758716') {
    return readFile(path.resolve('fixtures/sources/kns/pages/2026-12-21/product-758716.html'));
  }
  return fixturePageBytes(productId);
}

interface Fixture {
  target: Awaited<ReturnType<typeof createFixtureDatabase>>;
  db: Db;
  evidenceDir: string;
  clock: SimulationClock;
  marketKey: 'ru-moscow' | 'us-online';
  config: MarketConfig;
  ctx(overrides?: Partial<DailyContext> & { config?: MarketConfig }): DailyContext;
  runSim<T>(fn: (session: Parameters<Parameters<typeof runWithWriterSession>[2]>[0]) => Promise<T>): Promise<T>;
  cleanup(): Promise<void>;
}

async function createFixture(marketKey: 'ru-moscow' | 'us-online', start: string, config?: MarketConfig): Promise<Fixture> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-release-admission-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const resolved = config ?? (await loadMarketConfig(marketKey));
    const clock = new SimulationClock(start);
    const fixture: Fixture = {
      target,
      db,
      evidenceDir,
      clock,
      marketKey,
      config: resolved,
      ctx(overrides = {}) {
        return {
          profile: 'simulation',
          clock,
          config: overrides.config ?? resolved,
          evidenceDir,
          ...overrides,
        };
      },
      async runSim(fn) {
        const opened = await runWithWriterSession(
          target.url,
          { requireSchema: true, verifyClock: false },
          fn,
        );
        if (opened.busy) throw new Error('unexpected busy writer session');
        return opened.value;
      },
      async cleanup() {
        await closeDb(db);
        await target.stop();
        await rm(evidenceDir, { recursive: true, force: true });
      },
    };
    return fixture;
  } catch (error) {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
    throw error;
  }
}

async function provision(fx: Fixture, ctx = fx.ctx()): Promise<void> {
  const result = await fx.runSim((session) =>
    provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'release admission fixture' }),
  );
  assert.equal(result.status, 'provisioned');
}

function marketAcquisition(fx: Fixture): ScriptedAcquisition {
  return new ScriptedAcquisition(async (input) =>
    responseBytes(input, await marketFixtureBytes(fx.marketKey, input.request.productId)),
  );
}

async function collect(fx: Fixture, ctx = fx.ctx()): Promise<Awaited<ReturnType<typeof collectDailyCurrentDay>>> {
  return fx.runSim((session) =>
    collectDailyCurrentDay(session, ctx, { acquisition: marketAcquisition(fx) }),
  );
}

async function approve(fx: Fixture, ctx: DailyContext, interpretationId: string) {
  const inspection = await fx.runSim((session) =>
    inspectInterpretation(session, ctx, { interpretationId }),
  );
  return fx.runSim((session) =>
    reviewInterpretation(session, ctx, {
      action: 'approve',
      interpretationId,
      actor: 'owner',
      reason: 'test baseline approval',
      reviewDigest: inspection.reviewDigest,
    }),
  );
}

test('provision admits active releases once, re-enroll dedups and provision digest equals market identity', async () => {
  const fx = await createFixture('ru-moscow', '2026-12-20T09:00:00.000Z');
  try {
    await provision(fx);
    const rows = await fx.db
      .selectFrom('source_release')
      .select(['source_key', 'release', 'contract_digest', 'admitted_at'])
      .orderBy('source_key')
      .execute();
    assert.deepEqual(rows.map((row) => row.source_key), ['citilink', 'kns', 'regard']);
    for (const row of rows) {
      const source = fx.config.sources[row.source_key]!;
      assert.equal(Number(row.release), source.release);
      assert.equal(row.contract_digest, source.contractDigest);
    }
    const scopes = await fx.db
      .selectFrom('scope')
      .innerJoin('source', 'source.id', 'scope.source_id')
      .select(['source.key as sourceKey', 'scope.boundary_version as boundaryVersion'])
      .orderBy('source.key')
      .execute();
    assert.deepEqual(
      scopes.map((row) => [row.sourceKey, Number(row.boundaryVersion)]),
      [['citilink', 1], ['kns', 1], ['regard', 1]],
    );
    const identity = await getLedgerIdentity(fx.db);
    assert.equal(identity.provisionDigest, fx.config.provisionDigest);
    assert.equal(
      fx.config.provisionDigest,
      marketIdentity(marketFor('ru-moscow'), REVIEWED_SAFETY_POLICY),
    );

    const before = rows.map((row) => `${row.source_key}:${String(new Date(row.admitted_at).toISOString())}`);
    const again = await fx.runSim((session) =>
      provisionReviewedLedger(session, fx.ctx(), { actor: 'test', reason: 'repeat provision' }),
    );
    assert.equal(again.status, 'already_provisioned');
    const after = await fx.db
      .selectFrom('source_release')
      .select(['source_key', 'admitted_at'])
      .orderBy('source_key')
      .execute();
    assert.deepEqual(
      after.map((row) => `${row.source_key}:${String(new Date(row.admitted_at).toISOString())}`),
      before,
    );

    const enrolled = await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-20',
        endBefore: null,
        actor: 'test',
        reason: 'first enroll',
      }),
    );
    assert.equal(enrolled.items.length, 3);
    assert.ok(enrolled.items.every((item) => item.status === 'enrolled' && !item.admitted));
    const reenrolled = await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-20',
        endBefore: null,
        actor: 'test',
        reason: 'repeat enroll',
      }),
    );
    assert.ok(reenrolled.items.every((item) => item.status === 'already_enrolled' && !item.admitted));
    const count = await sql<{ count: number }>`select count(*)::int as count from source_release`.execute(fx.db);
    assert.equal(Number(count.rows[0]?.count), 3);
  } finally {
    await fx.cleanup();
  }
});

test('a foreign-digest release row makes enroll throw RELEASE_MISMATCH and collect skip only that source', async () => {
  const fx = await createFixture('us-online', '2026-12-20T15:00:00.000Z');
  try {
    await provision(fx);
    await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-20',
        endBefore: null,
        actor: 'test',
        reason: 'enroll all US sources',
      }),
    );
    await sql`
      insert into source_release(source_key, release, contract_digest, contract)
      values ('beachaudio', 2, ${'f'.repeat(64)}, '{"key":"beachaudio","release":2}'::jsonb)
    `.execute(fx.db);
    const bumped = bumpedConfig('us-online', 'beachaudio', 2);
    const bumpedCtx = fx.ctx({ config: bumped });
    await assert.rejects(
      () =>
        fx.runSim((session) =>
          enrollSources(session, bumpedCtx, {
            start: '2026-12-21',
            endBefore: null,
            sourceKey: 'beachaudio',
            actor: 'test',
            reason: 'bumped enroll',
          }),
        ),
      (error: unknown) => error instanceof DailyError && error.code === 'RELEASE_MISMATCH',
    );
    const collected = await collect(fx, bumpedCtx);
    const stopped = collected.results.find((row) => row.sourceKey === 'beachaudio')!;
    assert.equal(stopped.status, 'skipped');
    assert.equal(stopped.reasonCode, 'RELEASE_MISMATCH');
    for (const key of ['hssl', 'staples', 'asus-eshop-us']) {
      const row = collected.results.find((result) => result.sourceKey === key)!;
      assert.notEqual(row.status, 'skipped', key);
      assert.notEqual(row.reasonCode, 'RELEASE_MISMATCH', key);
    }
  } finally {
    await fx.cleanup();
  }
});

test('beachaudio release 2 bump verifies, supersedes the old slot, closes the old enrollment and holds the new baseline until approval', async () => {
  const fx = await createFixture('us-online', '2026-12-19T15:00:00.000Z');
  try {
    await provision(fx);
    await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-19',
        endBefore: null,
        sourceKey: 'beachaudio',
        actor: 'test',
        reason: 'enroll release 1',
      }),
    );
    const day1 = await collect(fx);
    assert.equal(day1.results.length, 1);
    assert.equal(day1.results[0]?.status, 'review_required');
    const approved1 = await approve(fx, fx.ctx(), day1.results[0]!.interpretationId!);
    assert.equal(approved1.status, 'published');

    const bumped = bumpedConfig('us-online', 'beachaudio', 2);
    const bumpedCtx = fx.ctx({ config: bumped });
    const verify = await fx.runSim((session) =>
      provisionReviewedLedger(session, bumpedCtx, { actor: 'test', reason: 'verify after bump' }),
    );
    assert.equal(verify.status, 'already_provisioned');

    fx.clock.set('2026-12-20T15:00:00.000Z');
    const enrolled = await fx.runSim((session) =>
      enrollSources(session, bumpedCtx, {
        start: '2026-12-21',
        endBefore: null,
        sourceKey: 'beachaudio',
        actor: 'test',
        reason: 'enroll release 2',
      }),
    );
    assert.equal(enrolled.items[0]?.release, 2);
    assert.equal(enrolled.items[0]?.admitted, true);
    const releaseRow = await fx.db
      .selectFrom('source_release')
      .select(['release', 'contract_digest'])
      .where('source_key', '=', 'beachaudio')
      .where('release', '=', 2)
      .executeTakeFirstOrThrow();
    assert.equal(releaseRow.contract_digest, bumped.sources.beachaudio!.contractDigest);
    const scopes = await fx.db
      .selectFrom('scope')
      .innerJoin('source', 'source.id', 'scope.source_id')
      .select(['scope.id', 'scope.boundary_version as boundaryVersion'])
      .where('source.key', '=', 'beachaudio')
      .orderBy('scope.boundary_version')
      .execute();
    assert.deepEqual(scopes.map((row) => Number(row.boundaryVersion)), [1, 2]);
    const enrollments = await sql<{
      scope_id: string;
      starts_on: string;
      ends_before: string | null;
    }>`
      select scope_id::text as scope_id,
        to_char(starts_on, 'YYYY-MM-DD') as starts_on,
        case when ends_before is null then null else to_char(ends_before, 'YYYY-MM-DD') end as ends_before
      from daily_enrollment
      where scope_id = any(${scopes.map((row) => row.id)}::bigint[])
      order by starts_on
    `.execute(fx.db);
    assert.equal(enrollments.rows.length, 2);
    assert.equal(enrollments.rows[0]!.starts_on, '2026-12-19');
    assert.equal(enrollments.rows[0]!.ends_before, '2026-12-21');
    assert.equal(enrollments.rows[1]!.starts_on, '2026-12-21');
    assert.equal(enrollments.rows[1]!.ends_before, null);

    fx.clock.set('2026-12-20T15:10:00.000Z');
    const oldSlot = await collect(fx, bumpedCtx);
    assert.equal(oldSlot.results.length, 1);
    assert.equal(oldSlot.results[0]?.status, 'skipped');
    assert.equal(oldSlot.results[0]?.reasonCode, 'RELEASE_SUPERSEDED');

    fx.clock.set('2026-12-21T15:00:00.000Z');
    const day3 = await collect(fx, bumpedCtx);
    const held = day3.results[0]!;
    assert.equal(held.status, 'review_required');
    const inspection = await fx.runSim((session) =>
      inspectInterpretation(session, bumpedCtx, { interpretationId: held.interpretationId! }),
    );
    assert.deepEqual(inspection.hardReasons, []);
    assert.ok(inspection.holdReasons.includes('BASELINE_REQUIRED'));
    assert.equal(inspection.canApprove, true);
    const approved2 = await approve(fx, bumpedCtx, held.interpretationId!);
    assert.equal(approved2.status, 'published');
    assert.ok(approved2.publicationId);
  } finally {
    await fx.cleanup();
  }
});

test('ledger at release 2 while code is at release 1 reports RELEASE_AHEAD', async () => {
  const fx = await createFixture('us-online', '2026-12-20T15:00:00.000Z');
  try {
    await provision(fx);
    await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-20',
        endBefore: null,
        sourceKey: 'beachaudio',
        actor: 'test',
        reason: 'enroll release 1',
      }),
    );
    await sql`
      insert into source_release(source_key, release, contract_digest, contract)
      values ('beachaudio', 2, ${'a'.repeat(64)}, '{"key":"beachaudio","release":2}'::jsonb)
    `.execute(fx.db);
    const stop = await releaseStopTx(fx.db, fx.config.sources.beachaudio!);
    assert.equal(stop, 'RELEASE_AHEAD');
    await assert.rejects(
      () =>
        fx.runSim((session) =>
          enrollSources(session, fx.ctx(), {
            start: '2026-12-21',
            endBefore: null,
            sourceKey: 'beachaudio',
            actor: 'test',
            reason: 'enroll ahead',
          }),
        ),
      (error: unknown) => error instanceof DailyError && error.code === 'RELEASE_AHEAD',
    );
    const collected = await collect(fx);
    assert.equal(collected.results.length, 1);
    assert.equal(collected.results[0]?.status, 'skipped');
    assert.equal(collected.results[0]?.reasonCode, 'RELEASE_AHEAD');
  } finally {
    await fx.cleanup();
  }
});

test('publishTx refuses when the admitted release row is missing', async () => {
  const fx = await createFixture('us-online', '2026-12-19T15:00:00.000Z');
  try {
    await provision(fx);
    await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-19',
        endBefore: null,
        sourceKey: 'beachaudio',
        actor: 'test',
        reason: 'enroll release 1',
      }),
    );
    const day = await collect(fx);
    const approved = await approve(fx, fx.ctx(), day.results[0]!.interpretationId!);
    assert.equal(approved.status, 'published');
    const publication = await fx.db
      .selectFrom('publication')
      .innerJoin('interpretation', 'interpretation.id', 'publication.interpretation_id')
      .select([
        'interpretation.id as interpretationId',
        'publication.scope_id as scopeId',
        'publication.scheduled_for as scheduledFor',
      ])
      .orderBy('publication.id', 'desc')
      .executeTakeFirstOrThrow();
    await withFixtureTriggersDisabled(fx.db, async (trx) => {
      await sql`delete from source_release where source_key = 'beachaudio'`.execute(trx);
    });
    await assert.rejects(
      () =>
        fx.runSim((session) =>
          session.transaction((trx) =>
            publishTx(
              trx,
              {
                interpretationId: publication.interpretationId,
                scopeId: publication.scopeId,
                scheduledFor: new Date(publication.scheduledFor),
                mode: { kind: 'initial' },
              },
              new Date('2026-12-19T15:10:00.000Z'),
            ),
          ),
        ),
      (error: unknown) => error instanceof DailyError && error.code === 'RELEASE_MISMATCH',
    );
  } finally {
    await fx.cleanup();
  }
});

test('profile guard accepts a database source subset, refuses an unknown source and refuses ru-moscow-r5', async () => {
  const full = await loadMarketConfig('us-online');
  const fx = await createFixture('us-online', '2026-12-20T15:00:00.000Z', full);
  try {
    await fx.runSim((session) =>
      provisionReviewedLedger(
        session,
        fx.ctx({ profile: 'live' }),
        { actor: 'test', reason: 'live guard fixture' },
      ),
    );
    await createInitialDatabaseProfileGuard(full).assertOperationalDatabase(fx.db);
    await createInitialDatabaseProfileGuard({ marketKey: 'us-online' }).assertOperationalDatabase(fx.db);
    await sql`
      insert into source(key, store_name, homepage, enabled)
      values ('mystery', 'Mystery', 'https://mystery.example', true)
    `.execute(fx.db);
    await assert.rejects(
      () => createInitialDatabaseProfileGuard({ marketKey: 'us-online' }).assertOperationalDatabase(fx.db),
      /unexpected sources/,
    );
  } finally {
    await fx.cleanup();
  }

  const catalogs = readCatalogs();
  const selected = SOURCES.filter((source) => source.key === 'beachaudio');
  const lock: SourceLock = Object.fromEntries(
    Object.entries(readLock()).filter(([id]) => id.startsWith('beachaudio@')),
  );
  const subset = buildMarketConfig('us-online', { sources: selected, catalogs, lock });
  const subsetFx = await createFixture('us-online', '2026-12-20T15:00:00.000Z', subset);
  try {
    await subsetFx.runSim((session) =>
      provisionReviewedLedger(
        session,
        subsetFx.ctx({ profile: 'live' }),
        { actor: 'test', reason: 'live subset guard fixture' },
      ),
    );
    const keys = await subsetFx.db.selectFrom('source').select('key').execute();
    assert.deepEqual(keys.map((row) => row.key), ['beachaudio']);
    await createInitialDatabaseProfileGuard({ marketKey: 'us-online' }).assertOperationalDatabase(subsetFx.db);
  } finally {
    await subsetFx.cleanup();
  }

  assert.throws(
    () => createInitialDatabaseProfileGuard({ marketKey: 'ru-moscow', deploymentKey: 'ru-moscow-r5' }),
    (error: unknown) => error instanceof DailyError && error.code === 'V1_DEPLOYMENT',
  );
  assert.throws(
    () => createInitialDatabaseProfileGuard({ deploymentKey: 'ru-moscow-r5' }),
    (error: unknown) => error instanceof DailyError && error.code === 'V1_DEPLOYMENT',
  );
});

test('collecting twice on a published slot reports already_published', async () => {
  const fx = await createFixture('us-online', '2026-12-19T15:00:00.000Z');
  try {
    await provision(fx);
    await fx.runSim((session) =>
      enrollSources(session, fx.ctx(), {
        start: '2026-12-19',
        endBefore: null,
        sourceKey: 'beachaudio',
        actor: 'test',
        reason: 'enroll release 1',
      }),
    );
    const first = await collect(fx);
    const approved = await approve(fx, fx.ctx(), first.results[0]!.interpretationId!);
    assert.equal(approved.status, 'published');
    fx.clock.set('2026-12-19T15:10:00.000Z');
    const second = await collect(fx);
    assert.equal(second.results.length, 1);
    assert.equal(second.results[0]?.status, 'already_published');
    assert.equal(second.results[0]?.reasonCode, 'ALREADY_PUBLISHED');
    assert.equal(second.results[0]?.publicationId, approved.publicationId);
  } finally {
    await fx.cleanup();
  }
});
