import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql, type Transaction } from 'kysely';
import { closeDb, createDb, type Database } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { createSessionClock, type DailyContext } from '../src/domain/daily-clock.ts';
import { drift30 } from '../src/domain/watchlist-gate.ts';
import { RegardAdapter } from '../src/sources/regard/adapter.ts';
import { CitilinkAdapter } from '../src/sources/citilink/adapter.ts';
import {
  addDaysIso,
  getDailyStatus,
  listExpectedSlots,
  localDateAt,
  slotGeometry,
} from '../src/domain/daily-calendar.ts';
import {
  collectDailyCurrentDay,
  recoverStaleDailyAttempts,
  retryFailedDailyRun,
} from '../src/domain/daily-collect.ts';
import {
  inspectInterpretation,
  reviewInterpretation,
} from '../src/domain/daily-review.ts';
import {
  clearOrigin,
  disableSourceStandalone,
  enableSource,
  endEnrollment,
  enrollSources,
  provisionReviewedLedger,
} from '../src/domain/daily-ledger.ts';
import { getOffers, getOffersWithProvenance } from '../src/domain/query.ts';
import { assertFixtureLedger, createInitialDatabaseProfileGuard, getLedgerIdentity } from '../src/domain/profile-guard.ts';
import {
  REVIEWED_SAFETY_POLICY,
  type SafetyPolicy,
} from '../src/domain/boundary.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import type { MarketConfig } from '../src/domain/market-config.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../src/domain/daily-simulation.ts';
import type { WireResult } from '../src/domain/daily-acquisition.ts';
import {
  SessionError,
  runWithWriterSession,
  type WriterSession,
} from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

interface SimSetup {
  target: Awaited<ReturnType<typeof createFixtureDatabase>>;
  db: ReturnType<typeof createDb>;
  evidenceDir: string;
  config: MarketConfig;
  clock: SimulationClock;
  ctx: DailyContext;
  cleanup: () => Promise<void>;
}

const pageCache = new Map<string, Uint8Array>();
const productSource: Record<string, string> = {
  '795365': 'regard',
  '493607': 'regard',
  '730436': 'regard',
  '745582': 'regard',
  '2192810': 'citilink',
  '2100619': 'citilink',
  '2083401': 'citilink',
  '2106127': 'citilink',
};
const fixtureDate: Record<string, string> = {
  '745582': '2026-12-29',
  '2106127': '2026-12-29',
};

async function pageBytes(productId: string): Promise<Uint8Array> {
  const cached = pageCache.get(productId);
  if (cached) return cached;
  const sourceKey = productSource[productId];
  if (!sourceKey) throw new Error(`unknown fixture product ${productId}`);
  const bytes = await readFile(
    path.resolve(
      `fixtures/sources/${sourceKey}/pages/${fixtureDate[productId] ?? '2026-12-19'}/product-${productId}.html`,
    ),
  );
  pageCache.set(productId, bytes);
  return bytes;
}

async function setupSim(options: {
  start?: string;
  safetyPolicy?: SafetyPolicy;
  strictAdapters?: boolean;
} = {}): Promise<SimSetup> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-daily-test-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadTestMarketConfig(
      'ru-moscow',
      ['regard', 'citilink'],
      options.safetyPolicy ? { safetyPolicy: options.safetyPolicy } : {},
    );
    const clock = new SimulationClock(options.start ?? '2026-12-19T06:30:00.000Z');
    const ctx: DailyContext = {
      profile: 'simulation',
      clock,
      config,
      evidenceDir,
      ...(options.strictAdapters
        ? {}
        : { simulationAdapters: { regard: new RegardAdapter(), citilink: new CitilinkAdapter() } }),
    };
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) => provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'simulation provision' }),
    );
    if (opened.busy) throw new Error('unexpected busy during provisioning');
    return {
      target,
      db,
      evidenceDir,
      config,
      clock,
      ctx,
      cleanup: async () => {
        await closeDb(db);
        await target.stop();
        await rm(evidenceDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
    throw error;
  }
}

async function runSim<T>(
  setup: SimSetup,
  fn: (session: WriterSession) => Promise<T>,
  options: { expectedProfile?: 'simulation' } = {},
): Promise<T> {
  const opened = await runWithWriterSession(
    setup.target.url,
    {
      requireSchema: true,
      expectedProfile: options.expectedProfile ?? 'simulation',
      verifyClock: false,
    },
    fn,
  );
  if (opened.busy) throw new Error('unexpected busy writer session');
  return opened.value;
}

function makeAcquisition(
  handler?: (input: Parameters<ScriptedAcquisition['dispatch']>[0], callIndex: number) => Promise<WireResult> | WireResult,
): ScriptedAcquisition {
  let calls = 0;
  return new ScriptedAcquisition(async (input) => {
    calls += 1;
    if (handler) return handler(input, calls);
    return responseBytes(input, await pageBytes(input.request.productId));
  });
}

async function enrollBoth(setup: SimSetup, start = '2026-12-19', endBefore?: string) {
  return runSim(setup, (session) =>
    enrollSources(session, setup.ctx, {
      start,
      endBefore: endBefore ?? null,
      opensLocal: '09:00',
      actor: 'test',
      reason: 'enroll reviewed scopes',
    }),
  );
}

async function collect(setup: SimSetup, acquisition: ScriptedAcquisition, automaticVerdict = false) {
  return runSim(setup, (session) =>
    collectDailyCurrentDay(session, setup.ctx, { acquisition, automaticVerdict }),
  );
}

async function inspectInterpretationForTest(setup: SimSetup, interpretationId: string) {
  return runSim(setup, (session) =>
    inspectInterpretation(session, setup.ctx, { interpretationId }),
  );
}

async function approve(
  setup: SimSetup,
  interpretationId: string,
  expectedPublicationId?: string,
  reviewDigest?: string,
) {
  const digest =
    reviewDigest ?? (await inspectInterpretationForTest(setup, interpretationId)).reviewDigest;
  return runSim(setup, (session) =>
    reviewInterpretation(session, setup.ctx, {
      action: 'approve',
      interpretationId,
      actor: 'owner',
      reason: 'manual evidence approval',
      reviewDigest: digest,
      ...(expectedPublicationId ? { expectedPublicationId } : {}),
    }),
  );
}

async function replay(
  setup: SimSetup,
  interpretationId: string,
  expectedPublicationId?: string,
) {
  return runSim(setup, (session) =>
    reviewInterpretation(session, setup.ctx, {
      action: 'replay',
      interpretationId,
      actor: 'owner',
      reason: 'offline replay',
      ...(expectedPublicationId ? { expectedPublicationId } : {}),
    }),
  );
}

test('provisioning is atomic/idempotent, disabled state is legitimate, fixtures cannot write live', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const identity = await getLedgerIdentity(db);
    assert.equal(identity.profile, 'unclassified');
    const guard = createInitialDatabaseProfileGuard();
    await assert.rejects(() => guard.assertOperationalDatabase(db), /unclassified/);

    const config = await loadTestMarketConfig('ru-moscow', ['regard', 'citilink']);
    const clock = new SimulationClock('2026-12-19T06:30:00.000Z');
    const ctx: DailyContext = { profile: 'live', clock, config };
    const provisioned = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: true },
      (session) => provisionReviewedLedger(session, ctx, { actor: 'operator', reason: 'initial live provision' }),
    );
    assert.equal(provisioned.busy, false);
    if (provisioned.busy) return;
    assert.equal(provisioned.value.status, 'provisioned');
    await guard.assertOperationalDatabase(db);
    const identityAfter = await getLedgerIdentity(db);
    assert.equal(identityAfter.profile, 'live');
    assert.ok(identityAfter.provisionDigest);
    assert.equal(identityAfter.ledgerId, provisioned.value.ledgerId);

    const counts = await sql<{
      enrollments: number;
      runs: number;
      bindings: number;
      observations: number;
      publications: number;
      decisions: number;
    }>`select
      (select count(*)::int from daily_enrollment) as enrollments,
      (select count(*)::int from run) as runs,
      (select count(*)::int from binding) as bindings,
      (select count(*)::int from observation) as observations,
      (select count(*)::int from publication) as publications,
      (select count(*)::int from ledger_decision) as decisions
    `.execute(db);
    assert.deepEqual(counts.rows[0], {
      enrollments: 0,
      runs: 0,
      bindings: 0,
      observations: 0,
      publications: 0,
      decisions: 1,
    });

    // Disable one source; repeated provision must preserve disabled state and existing rows.
    const disabled = await disableSourceStandalone(target.url, {
      sourceKey: 'regard',
      actor: 'operator',
      reason: 'safety stop',
    });
    assert.equal(disabled.changed, true);
    const again = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: true, expectedProfile: 'live' },
      (session) => provisionReviewedLedger(session, ctx, { actor: 'operator', reason: 'repeat provision' }),
    );
    assert.equal(again.busy, false);
    if (again.busy) return;
    assert.equal(again.value.status, 'already_provisioned');
    assert.deepEqual(again.value.disabledSources, ['regard']);
    const sourceAfter = await db
      .selectFrom('source')
      .select(['key', 'enabled'])
      .where('key', '=', 'regard')
      .executeTakeFirstOrThrow();
    assert.equal(sourceAfter.enabled, false);
    const decisionCount = await sql<{ count: number }>`select count(*)::int as count from ledger_decision`.execute(db);
    assert.equal(Number(decisionCount.rows[0]?.count), 2);

    // Live ledger rejects fixture operations and mismatched origin attempts.
    await assert.rejects(() => assertFixtureLedger(db), /not 'fixture'/);
    await assert.rejects(() => assertFixtureLedger(db), /profile is 'live'/);
    const badOrigin = await sql`
      insert into run(scope_id, scheduled_for, attempt, status, started_at, manifest, acquisition_origin, enrollment_id, local_date)
      values ((select id from scope limit 1), '2026-12-19T06:00:00Z', 1, 'running', now(), '{}'::jsonb, 'fixture', null, null)
    `.execute(db).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(badOrigin instanceof Error);
    assert.match(badOrigin.message, /attempt origin does not match ledger identity/);
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('0002 migration preserves populated 0001 legacy rows and refuses promotion/classification', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    const initSql = await readFile(path.resolve('db/migrations/0001_init.sql'), 'utf8');
    await sql.raw(initSql).execute(db);
    await sql`
      insert into market(key,country,region,display_name,tz) values ('ru-moscow','RU','Москва','Москва','Europe/Moscow')
    `.execute(db);
    await sql`insert into source(key,store_name,homepage,enabled) values ('legacy','Legacy','https://legacy.example',true)`.execute(db);
    await sql`
      insert into scope(source_id,market_id,locale,channel,assortment,boundary_version,active_from)
      values ((select id from source), (select id from market), 'ru-RU','web','legacy',1,'2026-01-01T00:00:00Z')
    `.execute(db);
    await sql`
      insert into run(scope_id, scheduled_for, attempt, status, started_at, finished_at, manifest, stats)
      values ((select id from scope), '2026-12-18T22:30:00Z', 1, 'completed', '2026-12-18T22:30:00Z',
              '2026-12-18T22:30:00Z', '{"captureDigest":"legacy"}'::jsonb, '{}'::jsonb)
    `.execute(db);
    await sql`
      insert into interpretation(run_id, scope_id, scheduled_for, adapter_build, rules_version, catalog_version,
        policy_id, created_at, state, quality_report, supersedes_id)
      values ((select id from run), (select id from scope), '2026-12-18T22:30:00Z', 'legacy@1', '1','1',null,
              '2026-12-18T22:30:00Z', 'accepted', '{}'::jsonb, null)
    `.execute(db);
    await sql`
      insert into publication(scope_id, scheduled_for, interpretation_id, published_at, superseded_at, reason)
      values ((select id from scope), '2026-12-18T22:30:00Z', (select id from interpretation),
              '2026-12-18T22:30:00Z', null, null)
    `.execute(db);

    const dailySql = await readFile(path.resolve('db/migrations/0002_daily_ledger.sql'), 'utf8');
    await sql.raw(dailySql).execute(db);
    const legacyRun = await sql<{
      acquisition_origin: string;
      scheduled_for: Date;
      local_date: string | null;
      enrollment_id: string | null;
    }>`select acquisition_origin, scheduled_for, local_date, enrollment_id from run`.execute(db);
    assert.equal(legacyRun.rows[0]?.acquisition_origin, 'legacy');
    assert.equal(new Date(legacyRun.rows[0]!.scheduled_for).toISOString(), '2026-12-18T22:30:00.000Z');
    assert.equal(legacyRun.rows[0]?.local_date, null);
    assert.equal(legacyRun.rows[0]?.enrollment_id, null);
    const viewDef = await sql<{ definition: string }>`
      select pg_get_viewdef('current_snapshot'::regclass) as definition
    `.execute(db);
    assert.match(viewDef.rows[0]?.definition ?? '', /enabled/);

    // Legacy populated ledger cannot be promoted/classified.
    await assert.rejects(
      () =>
        sql`
          update ledger_identity
          set profile = 'live', initialized_at = now(), initialized_by = 'operator',
              provision_digest = repeat('a', 64)
          where singleton
        `.execute(db),
      /classified|cannot classify populated ledger/,
    );
    const liveSql = await readFile(path.resolve('db/migrations/0003_live_watchlist.sql'), 'utf8');
    await sql.raw(liveSql).execute(db);
    const releaseSql = await readFile(path.resolve('db/migrations/0004_source_release.sql'), 'utf8');
    await sql.raw(releaseSql).execute(db);
    const identity = await getLedgerIdentity(db);
    assert.equal(identity.profile, 'unclassified');
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('calendar: Moscow boundaries, prospective enrollment rules, end-enrollment, DST SQL conversion', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:00:00.000Z' });
  try {
    const now = new Date('2026-12-19T06:00:00.000Z');
    // Provision without enrollment => zero obligations.
    const empty = await listExpectedSlots(setup.db, { from: '2026-12-19', to: '2026-12-26', asOf: now });
    assert.equal(empty.length, 0);

    // Retroactive enrollment rejected; current-day start allowed even after 09:00 Moscow.
    await assert.rejects(
      () => enrollBoth(setup, '2026-12-18'),
      /before current local date/,
    );
    setup.clock.set('2026-12-19T09:00:00.000Z'); // 12:00 Moscow
    const enrolled = await enrollBoth(setup, '2026-12-19');
    assert.equal(enrolled.items.length, 2);
    assert.ok(enrolled.items.every((item) => item.status === 'enrolled'));
    // Exact duplicate no-op; different interval/content with same start rejected.
    const duplicate = await enrollBoth(setup, '2026-12-19');
    assert.equal(duplicate.status, 'already_enrolled');
    await assert.rejects(() => enrollBoth(setup, '2026-12-19', '2026-12-25'), /different content/);

    const week = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-26',
      asOf: now,
    });
    assert.equal(week.length, 14);
    for (const slot of week) {
      assert.equal(slot.localDate >= '2026-12-19' && slot.localDate < '2026-12-26', true);
      assert.equal(slot.opensAt.toISOString(), `${slot.localDate === '2026-12-19' ? '2026-12-19' : slot.localDate}T06:00:00.000Z`);
      assert.equal(slot.closesAt.toISOString(), `${addDaysIso(slot.localDate, 0)}T21:00:00.000Z`);
    }
    const moscow = await slotGeometry(setup.db, week[0]!.enrollmentId, '2026-12-19');
    assert.equal(moscow.slotKey.toISOString(), '2026-12-18T21:00:00.000Z');
    assert.equal(moscow.opensAt.toISOString(), '2026-12-19T06:00:00.000Z');
    assert.equal(moscow.closesAt.toISOString(), '2026-12-19T21:00:00.000Z');
    assert.equal(await localDateAt(setup.db, 'Europe/Moscow', new Date('2026-12-18T20:59:59.999Z')), '2026-12-18');
    assert.equal(await localDateAt(setup.db, 'Europe/Moscow', new Date('2026-12-18T21:00:00.000Z')), '2026-12-19');

    // Opening inclusive, closing exclusive.
    const beforeOpen = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-27',
      asOf: new Date('2026-12-19T05:59:59.999Z'),
    });
    assert.equal(beforeOpen[0]?.windowState, 'scheduled');
    const atOpen = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-27',
      asOf: new Date('2026-12-19T06:00:00.000Z'),
    });
    assert.equal(atOpen[0]?.windowState, 'open');
    const beforeClose = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-27',
      asOf: new Date('2026-12-19T20:59:59.999Z'),
    });
    assert.equal(beforeClose[0]?.windowState, 'open');
    const atClose = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-27',
      asOf: new Date('2026-12-19T21:00:00.000Z'),
    });
    assert.equal(atClose[0]?.windowState, 'closed');

    // End enrollment: past/today rejected; prospective exclusive shortening works.
    setup.clock.set('2026-12-20T00:00:00.000Z'); // 03:00 Moscow on 2026-12-20
    const enrollment = week[0]!;
    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          endEnrollment(session, setup.ctx, {
            enrollmentId: enrollment.enrollmentId,
            endBefore: '2026-12-19',
            actor: 'test',
            reason: 'retire',
          }),
        ),
      /retain at least one local date/,
    );
    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          endEnrollment(session, setup.ctx, {
            enrollmentId: enrollment.enrollmentId,
            endBefore: '2026-12-20',
            actor: 'test',
            reason: 'retire too soon',
          }),
        ),
      /strictly later than current local date/,
    );
    const ended = await runSim(setup, (session) =>
      endEnrollment(session, setup.ctx, {
        enrollmentId: enrollment.enrollmentId,
        endBefore: '2026-12-23',
        actor: 'test',
        reason: 'prospective retirement',
      }),
    );
    assert.equal(ended.status, 'ended');
    const afterEnd = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-26',
      asOf: now,
      sourceKey: enrollment.sourceKey,
    });
    assert.deepEqual(
      afterEnd.map((slot) => slot.localDate),
      ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'],
    );
    await assert.rejects(
      () => listExpectedSlots(setup.db, { from: '2026-12-26', to: '2026-12-26', asOf: now }),
      /later than --from/,
    );
    await assert.rejects(
      () => listExpectedSlots(setup.db, { from: '2025-01-01', to: '2026-12-26', asOf: now }),
      /cannot exceed 366/,
    );

    // DST SQL conversion independently checked through a separate reviewed-shaped enrollment.
    const boundaryRow = await sql<{ boundary: unknown }>`
      select boundary from daily_enrollment where id = ${enrollment.enrollmentId}::bigint
    `.execute(setup.db);
    const originalBoundary = boundaryRow.rows[0]!.boundary as Record<string, unknown>;
    await sql`insert into source(key,store_name,homepage,enabled) values ('dst-source','DST','https://dst.example',true)`.execute(setup.db);
    await sql`insert into source_policy(source_id,version,rights,trust_class,reviewed_at) values ((select id from source where key='dst-source'),1,'test','B',now())`.execute(setup.db);
    await sql`
      insert into scope(source_id,market_id,locale,channel,assortment,boundary_version,active_from)
      values ((select id from source where key='dst-source'), (select id from market limit 1),
              'en-US','web','dst',1,'2026-01-01T00:00:00Z')
    `.execute(setup.db);
    const dstScope = (originalBoundary as { scope: Record<string, unknown> }).scope;
    const dstBoundary = {
      ...originalBoundary,
      scope: { ...dstScope, sourceKey: 'dst-source', country: 'US', region: 'New York', timezone: 'America/New_York' },
    };
    const dstPolicy = await sql<{ id: string }>`
      select source_policy.id::text from source_policy join source on source.id = source_policy.source_id where source.key='dst-source'
    `.execute(setup.db);
    const dstBoundaryDigest = await (async () => {
      const { digestValue } = await import('../src/domain/canonical-json.ts');
      return digestValue(dstBoundary);
    })();
    await sql`
      insert into daily_enrollment(scope_id, policy_id, starts_on, ends_before, timezone, opens_local,
        boundary_digest, boundary, adapter_build, rules_version, catalog_version, created_by, reason)
      values ((select id from scope where assortment='dst'),
              ${dstPolicy.rows[0]!.id}::bigint, '2026-03-08', '2026-03-10', 'America/New_York', '09:00',
              ${dstBoundaryDigest}, ${JSON.stringify(dstBoundary)}::jsonb,
              ${String(originalBoundary.adapterBuild)}, ${String(originalBoundary.rulesVersion)},
              ${String(originalBoundary.catalogVersion)}, 'test', 'dst calendar test')
    `.execute(setup.db);
    const dstSlots = await listExpectedSlots(setup.db, {
      from: '2026-03-08',
      to: '2026-03-10',
      asOf: new Date('2026-03-08T00:00:00.000Z'),
      sourceKey: 'dst-source',
    });
    assert.equal(dstSlots.length, 2);
    // 2026-03-08 is 23h in New York, midnight -> midnight; 09:00 local is 13:00Z.
    const march8 = dstSlots.find((slot) => slot.localDate === '2026-03-08')!;
    assert.equal(march8.opensAt.toISOString(), '2026-03-08T13:00:00.000Z');
    assert.equal(march8.closesAt.toISOString(), '2026-03-09T04:00:00.000Z');
    assert.equal((march8.closesAt.getTime() - march8.slotKey.getTime()) / 3600_000, 23);
  } finally {
    await setup.cleanup();
  }
});

test('default enrollment opens at 00:00 local (full local day)', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    const enrolled = await runSim(setup, (session) =>
      enrollSources(session, setup.ctx, {
        start: '2026-12-19',
        endBefore: null,
        sourceKey: 'regard',
        actor: 'test',
        reason: 'default opening time',
      }),
    );
    assert.equal(enrolled.items[0]?.status, 'enrolled');
    const [slot] = await listExpectedSlots(setup.db, {
      from: '2026-12-19',
      to: '2026-12-20',
      asOf: new Date('2026-12-19T06:30:00.000Z'),
    });
    assert.equal(slot?.opensAt.toISOString(), '2026-12-18T21:00:00.000Z');
    assert.equal(slot?.closesAt.toISOString(), '2026-12-19T21:00:00.000Z');
    const row = await sql<{ opens_local: string }>`
      select to_char(opens_local, 'HH24:MI:SS') as opens_local from daily_enrollment
    `.execute(setup.db);
    assert.equal(row.rows[0]?.opens_local, '00:00:00');
  } finally {
    await setup.cleanup();
  }
});

test('vertical: first hold -> offline approval -> publication -> idempotence -> original-run replay -> reliability status', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    const acquisition = makeAcquisition();
    const first = await collect(setup, acquisition);
    assert.equal(first.results.length, 2);
    assert.ok(first.results.every((row) => row.status === 'review_required'));
    assert.ok(first.results.every((row) => row.reasonCode === 'REVIEW_REQUIRED'));
    assert.ok(first.results.every((row) => row.publicationId === null));
    assert.equal(acquisition.calls.length, 8);
    assert.equal(new Set(acquisition.calls.map((call) => call.request.key)).size, 8);

    const counts = await sql<{
      runs: number;
      reservations: number;
      outcomes: number;
      captures: number;
      interpretations: number;
      observations: number;
      publications: number;
      stages: number;
      stage_evidence: number;
      decisions_other: number;
    }>`select
      (select count(*)::int from run) as runs,
      (select count(*)::int from dispatch_event where phase='reserved') as reservations,
      (select count(*)::int from dispatch_event where phase='outcome') as outcomes,
      (select count(*)::int from capture) as captures,
      (select count(*)::int from interpretation) as interpretations,
      (select count(*)::int from observation) as observations,
      (select count(*)::int from publication) as publications,
      (select count(*)::int from stage) as stages,
      (select count(*)::int from stage_evidence) as stage_evidence,
      (select count(*)::int from ledger_decision where action not in ('provision','enroll')) as decisions_other
    `.execute(setup.db);
    assert.deepEqual(counts.rows[0], {
      runs: 2,
      reservations: 8,
      outcomes: 8,
      captures: 8,
      interpretations: 2,
      observations: 0,
      publications: 0,
      stages: 8,
      stage_evidence: 8,
      decisions_other: 0,
    });
    const runStates = await sql<{
      attempt: number;
      status: string;
      reason_code: string;
      acquisition_completed_at: Date | null;
      finished_at: Date | null;
      initial_state: string;
    }>`select r.attempt, r.status, r.reason_code, r.acquisition_completed_at, r.finished_at, i.state as initial_state
        from run r join interpretation i on i.run_id=r.id and i.supersedes_id is null order by r.id`.execute(setup.db);
    assert.equal(runStates.rows.length, 2);
    for (const row of runStates.rows) {
      assert.equal(row.attempt, 1);
      assert.equal(row.status, 'completed');
      assert.equal(row.reason_code, 'REVIEW_REQUIRED');
      assert.equal(row.initial_state, 'review_required');
      assert.ok(row.acquisition_completed_at instanceof Date);
    }

    // Duplicate invocation adds no rows or dispatches.
    const duplicate = await collect(setup, acquisition);
    assert.ok(duplicate.results.every((row) => row.status === 'skipped' && row.reasonCode === 'ALREADY_ATTEMPTED'));
    assert.equal(acquisition.calls.length, 8);
    const runCountAfterDuplicate = await sql<{ count: number }>`select count(*)::int as count from run`.execute(setup.db);
    assert.equal(Number(runCountAfterDuplicate.rows[0]?.count), 2);

    // No offers before approval.
    const beforeOffers = await getOffers(setup.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-19T07:00:00.000Z',
    });
    assert.equal(beforeOffers.groups.flatMap((group) => group.offers).length, 0);
    assert.equal(beforeOffers.coverage.publishedSources, 0);

    const interpRows = await sql<{
      id: string;
      source_key: string;
      run_id: string;
      state: string;
      supersedes_id: string | null;
    }>`select i.id::text, src.key as source_key, i.run_id::text, i.state, i.supersedes_id::text
        from interpretation i join run r on r.id=i.run_id join scope s on s.id=r.scope_id
        join source src on src.id=s.source_id order by i.id`.execute(setup.db);
    const regardRoot = interpRows.rows.find((row) => row.source_key === 'regard')!;
    const citilinkRoot = interpRows.rows.find((row) => row.source_key === 'citilink')!;
    assert.equal(regardRoot.state, 'review_required');
    const originalRootStages = await sql<{
      id: string;
      row_key: string;
      decision: string;
      reasons: unknown;
      payload: unknown;
      binding_id: string | null;
    }>`select id::text, row_key, decision, reasons, payload, binding_id::text from stage
        where interpretation_id = ${regardRoot.id}::bigint order by id`.execute(setup.db);
    assert.equal(originalRootStages.rows.length, 4);
    assert.ok(originalRootStages.rows.every((row) => row.binding_id === null));

    const statusBefore = await getDailyStatus(setup.db, {
      origin: 'simulation',
      from: '2026-12-19',
      to: '2026-12-20',
      asOf: new Date('2026-12-19T07:00:00.000Z'),
    });
    const regardStatusBefore = statusBefore.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardStatusBefore.derivedState, 'review_required');
    assert.equal(regardStatusBefore.originalInterpretationState, 'review_required');
    assert.equal(regardStatusBefore.effectivePublicationId, null);
    assert.equal(regardStatusBefore.initialPublicationAt, null);
    assert.equal(regardStatusBefore.approvedLater, false);
    assert.equal(regardStatusBefore.acquisitionComplete, true);

    const approved = await approve(setup, regardRoot.id);
    assert.equal(approved.status, 'published');
    assert.equal(approved.alreadyResolved, false);
    assert.equal(approved.priorInterpretationId, regardRoot.id);
    assert.ok(approved.publicationId);
    assert.ok(approved.decisionId);
    const approvedInterpretationId = approved.interpretationId;
    const approvedPublicationId = approved.publicationId!;

    const runAfterApprove = await sql<{
      status: string;
      reason_code: string;
      acquisition_completed_at: Date | null;
      finished_at: Date | null;
      started_at: Date;
      attempts: number;
    }>`select status, reason_code, acquisition_completed_at, finished_at, started_at,
              (select count(*)::int from run) as attempts
        from run where id = ${regardRoot.run_id}::bigint`.execute(setup.db);
    assert.equal(runAfterApprove.rows[0]?.status, 'completed');
    assert.equal(runAfterApprove.rows[0]?.reason_code, 'REVIEW_REQUIRED');
    assert.equal(runAfterApprove.rows[0]?.attempts, 2);
    assert.ok(runAfterApprove.rows[0]?.acquisition_completed_at);

    // Approval creates observations/publication on a successor interpretation; original run/stages stay sealed.
    const afterApproveCounts = await sql<{
      runs: number;
      observations: number;
      publications: number;
      active_publications: number;
      approved_state: string;
      approved_supersedes: string | null;
    }>`select
      (select count(*)::int from run) as runs,
      (select count(*)::int from observation) as observations,
      (select count(*)::int from publication) as publications,
      (select count(*)::int from publication where superseded_at is null) as active_publications,
      (select state from interpretation where id = ${approvedInterpretationId}::bigint) as approved_state,
      (select supersedes_id::text from interpretation where id = ${approvedInterpretationId}::bigint) as approved_supersedes
    `.execute(setup.db);
    assert.equal(afterApproveCounts.rows[0]?.runs, 2);
    assert.equal(afterApproveCounts.rows[0]?.observations, 4);
    assert.equal(afterApproveCounts.rows[0]?.publications, 1);
    assert.equal(afterApproveCounts.rows[0]?.active_publications, 1);
    assert.equal(afterApproveCounts.rows[0]?.approved_state, 'accepted');
    assert.equal(afterApproveCounts.rows[0]?.approved_supersedes, regardRoot.id);

    const rootStagesAfter = await sql<{
      id: string;
      row_key: string;
      decision: string;
      reasons: unknown;
      payload: unknown;
      binding_id: string | null;
    }>`select id::text, row_key, decision, reasons, payload, binding_id::text from stage
        where interpretation_id = ${regardRoot.id}::bigint order by id`.execute(setup.db);
    assert.deepEqual(rootStagesAfter.rows, originalRootStages.rows);

    const captureRows = await sql<{ id: string; request_key: string; verified_at: Date }>`
      select id::text, request_key, verified_at from capture where run_id = ${regardRoot.run_id}::bigint order by request_key
    `.execute(setup.db);
    const originalCaptureIds = captureRows.rows.map((row) => row.id).sort();
    assert.equal(originalCaptureIds.length, 4);
    const evidenceAfterApprove = await sql<{ capture_id: string }>`
      select distinct se.capture_id::text from stage_evidence se
      join stage s on s.id = se.stage_id
      where s.interpretation_id = ${approvedInterpretationId}::bigint order by 1
    `.execute(setup.db);
    assert.deepEqual(evidenceAfterApprove.rows.map((row) => row.capture_id), originalCaptureIds);

    // Offers visible after approval, preserving Moscow price data and 36h freshness.
    const afterApproveOffers = await getOffers(setup.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-19T07:00:00.000Z',
    });
    const visibleOffers = afterApproveOffers.groups.flatMap((group) => group.offers);
    assert.deepEqual(visibleOffers.map((offer) => [offer.store.key, offer.price.minor]), [['regard', '11999000']]);
    assert.equal(afterApproveOffers.coverage.configuredSources, 2);
    assert.equal(afterApproveOffers.coverage.publishedSources, 1);
    assert.equal(afterApproveOffers.coverage.freshSources, 1);
    assert.equal(afterApproveOffers.coverage.eligibleSellers, 1);
    const provenance = await getOffersWithProvenance(
      setup.db,
      'ru-moscow',
      '2026-12-19T07:00:00.000Z',
    );
    assert.equal(provenance.length, 4);
    const prov5060 = provenance.find((row) => row.configSlug === 'rtx-5060-ti-16gb-gddr7-desktop');
    const capture493607 = captureRows.rows.find((row) => row.request_key === 'product:493607')!;
    assert.equal(prov5060?.captureVerifiedAt, new Date(capture493607.verified_at).toISOString());
    assert.equal(prov5060?.storeName, 'Регард');

    // Repeat approval is idempotent at the action boundary.
    const repeatedApprove = await approve(setup, regardRoot.id, undefined, approved.reviewDigest ?? undefined);
    assert.equal(repeatedApprove.alreadyResolved, true);
    assert.equal(repeatedApprove.decisionId, approved.decisionId);
    assert.equal(repeatedApprove.interpretationId, approvedInterpretationId);
    assert.equal(repeatedApprove.publicationId, approvedPublicationId);
    const countAfterRepeat = await sql<{ interpretations: number; publications: number; decisions: number }>`
      select (select count(*)::int from interpretation) as interpretations,
             (select count(*)::int from publication) as publications,
             (select count(*)::int from ledger_decision where action='approve') as decisions
    `.execute(setup.db);
    assert.equal(countAfterRepeat.rows[0]?.interpretations, 3);
    assert.equal(countAfterRepeat.rows[0]?.publications, 1);
    assert.equal(countAfterRepeat.rows[0]?.decisions, 1);

    // Wrong predecessor token is refused without mutating the active publication.
    await assert.rejects(
      () => replay(setup, approvedInterpretationId, '999999'),
      /not the active publication|STALE_PREDECESSOR/i,
    );
    const stillOnePub = await sql<{ count: number; active: string | null }>`
      select (select count(*)::int from publication) as count,
             (select id::text from publication where superseded_at is null) as active
    `.execute(setup.db);
    assert.equal(stillOnePub.rows[0]?.count, 1);
    assert.equal(stillOnePub.rows[0]?.active, approvedPublicationId);

    // Offline replay of the approved interpretation: original captures, same run, no new attempt.
    const replay1 = await replay(setup, approvedInterpretationId, approvedPublicationId);
    assert.equal(replay1.status, 'published');
    assert.equal(replay1.supersededPublicationId, approvedPublicationId);
    assert.notEqual(replay1.publicationId, approvedPublicationId);
    const replay2 = await replay(setup, replay1.interpretationId, replay1.publicationId!);
    assert.equal(replay2.status, 'published');
    assert.equal(replay2.supersededPublicationId, replay1.publicationId);
    const afterReplay = await sql<{
      runs: number;
      interpretations: number;
      publications: number;
      active_publications: number;
      observations: number;
    }>`select
      (select count(*)::int from run) as runs,
      (select count(*)::int from interpretation) as interpretations,
      (select count(*)::int from publication) as publications,
      (select count(*)::int from publication where superseded_at is null) as active_publications,
      (select count(*)::int from observation) as observations
    `.execute(setup.db);
    assert.equal(afterReplay.rows[0]?.runs, 2);
    assert.equal(afterReplay.rows[0]?.interpretations, 5);
    assert.equal(afterReplay.rows[0]?.publications, 3);
    assert.equal(afterReplay.rows[0]?.active_publications, 1);
    assert.equal(afterReplay.rows[0]?.observations, 12);
    for (const interpretationId of [replay1.interpretationId, replay2.interpretationId]) {
      const evidence = await sql<{ capture_id: string }>`
        select distinct se.capture_id::text from stage_evidence se join stage s on s.id = se.stage_id
        where s.interpretation_id = ${interpretationId}::bigint order by 1
      `.execute(setup.db);
      assert.deepEqual(evidence.rows.map((row) => row.capture_id), originalCaptureIds);
      const interpretationRun = await sql<{ run_id: string; state: string }>`
        select run_id::text, state from interpretation where id = ${interpretationId}::bigint
      `.execute(setup.db);
      assert.equal(interpretationRun.rows[0]?.run_id, regardRoot.run_id);
      assert.equal(interpretationRun.rows[0]?.state, 'accepted');
    }
    // Original root stages, terminal run and captures remain untouched.
    const rootStagesFinal = await sql<{
      id: string;
      row_key: string;
      decision: string;
      reasons: unknown;
      payload: unknown;
      binding_id: string | null;
    }>`select id::text, row_key, decision, reasons, payload, binding_id::text from stage
        where interpretation_id = ${regardRoot.id}::bigint order by id`.execute(setup.db);
    assert.deepEqual(rootStagesFinal.rows, originalRootStages.rows);
    const runFinal = await sql<{ status: string; reason_code: string; acquisition_completed_at: Date | null; finished_at: Date | null }>`
      select status, reason_code, acquisition_completed_at, finished_at from run where id = ${regardRoot.run_id}::bigint
    `.execute(setup.db);
    assert.equal(runFinal.rows[0]?.status, 'completed');
    assert.equal(runFinal.rows[0]?.reason_code, 'REVIEW_REQUIRED');
    assert.equal(runFinal.rows[0]?.acquisition_completed_at?.toISOString(), runAfterApprove.rows[0]?.acquisition_completed_at?.toISOString());

    // Status keeps original acquisition quality/reliability facts separate from effective publication.
    const statusAfter = await getDailyStatus(setup.db, {
      origin: 'simulation',
      from: '2026-12-19',
      to: '2026-12-20',
      asOf: new Date('2026-12-19T07:00:00.000Z'),
    });
    const regardStatusAfter = statusAfter.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardStatusAfter.derivedState, 'published');
    assert.equal(regardStatusAfter.originalInterpretationState, 'review_required');
    assert.equal(regardStatusAfter.initialPublicationAt, null);
    assert.equal(regardStatusAfter.approvedLater, true);
    assert.equal(regardStatusAfter.corrected, true);
    assert.equal(regardStatusAfter.effectivePublicationId, replay2.publicationId);
    assert.equal(regardStatusAfter.localDate, regardStatusBefore.localDate);
    assert.equal(regardStatusAfter.slotKey, regardStatusBefore.slotKey);
    assert.equal(regardStatusAfter.opensAt, regardStatusBefore.opensAt);
    assert.equal(regardStatusAfter.closesAt, regardStatusBefore.closesAt);
    assert.deepEqual(regardStatusAfter.originalRunOutcome, regardStatusBefore.originalRunOutcome);
    assert.deepEqual(regardStatusAfter.acquisitionComplete, regardStatusBefore.acquisitionComplete);
    assert.equal(regardStatusAfter.suspensionKind, regardStatusBefore.suspensionKind);
    const citilinkStatusAfter = statusAfter.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(citilinkStatusAfter.derivedState, 'review_required');
    assert.equal(citilinkStatusAfter.effectivePublicationId, null);
    assert.equal(citilinkStatusAfter.approvedLater, false);
    void citilinkRoot;
  } finally {
    await setup.cleanup();
  }
});

test('baseline day two: explicit verdict publishes only the source with a compatible approved baseline', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    const dayOne = await collect(setup, makeAcquisition());
    assert.ok(dayOne.results.every((row) => row.status === 'review_required'));
    const regardRoot = await sql<{ id: string }>`
      select i.id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and i.supersedes_id is null
    `.execute(setup.db);
    const approved = await approve(setup, regardRoot.rows[0]!.id);
    assert.equal(approved.status, 'published');

    setup.clock.set('2026-12-20T06:30:00.000Z');
    const dayTwo = await collect(setup, makeAcquisition(), true);
    const regardDay2 = dayTwo.results.find((row) => row.sourceKey === 'regard')!;
    const citilinkDay2 = dayTwo.results.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(regardDay2.status, 'published');
    assert.equal(regardDay2.attempt, 1);
    assert.ok(regardDay2.publicationId);
    assert.equal(citilinkDay2.status, 'review_required');
    assert.equal(citilinkDay2.publicationId, null);
    const dayTwoRuns = await sql<{
      run_status: string;
      attempt: number;
      reason_code: string;
      source_key: string;
    }>`select r.status as run_status, r.attempt, r.reason_code, src.key as source_key
        from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id
        where r.local_date='2026-12-20' order by src.key`.execute(setup.db);
    assert.deepEqual(
      dayTwoRuns.rows.map((row) => [row.source_key, row.run_status, row.attempt, row.reason_code]),
      [
        ['citilink', 'completed', 1, 'REVIEW_REQUIRED'],
        ['regard', 'completed', 1, 'PUBLISHED'],
      ],
    );
    const regardObservationsDay2 = await sql<{ count: number }>`
      select count(*)::int as count from observation o join interpretation i on i.id=o.interpretation_id
      join run r on r.id=i.run_id where r.local_date='2026-12-20' and i.id=${regardDay2.interpretationId!}::bigint
    `.execute(setup.db);
    assert.equal(Number(regardObservationsDay2.rows[0]?.count), 4);
  } finally {
    await setup.cleanup();
  }
});

const FAST_SAFETY: SafetyPolicy = {
  ...REVIEWED_SAFETY_POLICY,
  minSpacingMs: 10,
  requestTimeoutMs: 100,
  endMarginMs: 100,
};

test('failure isolation, explicit retry, internal transient retry and quota edge', async () => {
  const setup = await setupSim({
    start: '2026-12-19T06:30:00.000Z',
    safetyPolicy: { ...FAST_SAFETY, maxDispatchesPerKey: 1, maxReservationsPerMoscowDate: 20 },
  });
  try {
    await enrollBoth(setup);
    let failRegardOnce = true;
    const acquisition = makeAcquisition((input) => {
      if (input.request.productId === '795365' && failRegardOnce) {
        failRegardOnce = false;
        return { kind: 'transport_error', code: 'DNS', bytesRead: null };
      }
      return pageBytes(input.request.productId).then((bytes) => responseBytes(input, bytes));
    });
    const first = await collect(setup, acquisition);
    const regardResult = first.results.find((row) => row.sourceKey === 'regard')!;
    const citilinkResult = first.results.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(regardResult.status, 'failed');
    assert.equal(regardResult.reasonCode, 'DNS');
    assert.equal(regardResult.interpretationId, null);
    assert.equal(citilinkResult.status, 'review_required');

    const regardRun = await sql<{
      id: string;
      status: string;
      reason_code: string;
      retryable: boolean;
      acquisition_completed_at: Date | null;
      captures: number;
      reservations: number;
      outcomes: number;
      stats: unknown;
    }>`select r.id::text, r.status, r.reason_code, r.retryable, r.acquisition_completed_at,
              (select count(*)::int from capture c where c.run_id=r.id) as captures,
              (select count(*)::int from dispatch_event e where e.run_id=r.id and e.phase='reserved') as reservations,
              (select count(*)::int from dispatch_event e where e.run_id=r.id and e.phase='outcome') as outcomes,
              r.stats
        from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id
        where src.key='regard'`.execute(setup.db);
    assert.equal(regardRun.rows[0]?.status, 'failed');
    assert.equal(regardRun.rows[0]?.reason_code, 'DNS');
    assert.equal(regardRun.rows[0]?.retryable, true);
    assert.equal(regardRun.rows[0]?.acquisition_completed_at, null);
    assert.equal(regardRun.rows[0]?.captures, 0);
    assert.equal(regardRun.rows[0]?.reservations, 1);
    assert.equal(regardRun.rows[0]?.outcomes, 1);
    const regardStats = regardRun.rows[0]?.stats as {
      requestOutcomes: Array<{ key: string; state: string; reasonCode: string | null }>;
    };
    assert.deepEqual(
      regardStats.requestOutcomes.map((row) => [row.key, row.state]),
      [
        ['product:795365', 'failed'],
        ['product:493607', 'not_dispatched'],
        ['product:730436', 'not_dispatched'],
        ['product:745582', 'not_dispatched'],
      ],
    );
    const bindingsBefore = await sql<{ count: number }>`select count(*)::int as count from binding`.execute(setup.db);
    assert.equal(Number(bindingsBefore.rows[0]?.count), 0);
    const publicationsBefore = await sql<{ count: number }>`select count(*)::int from publication`.execute(setup.db);
    assert.equal(Number(publicationsBefore.rows[0]?.count), 0);

    // Explicit retry requires the latest failed run id; it reacquires all required keys fresh.
    const callsBeforeRetry = acquisition.calls.length;
    const retry = await runSim(setup, (session) =>
      retryFailedDailyRun(session, setup.ctx, { acquisition }, { runId: regardRun.rows[0]!.id }),
    );
    assert.equal(retry.status, 'review_required');
    assert.equal(retry.attempt, 2);
    assert.notEqual(retry.runId, regardRun.rows[0]?.id);
    assert.equal(acquisition.calls.length - callsBeforeRetry, 4);
    assert.deepEqual(
      acquisition.calls.slice(callsBeforeRetry).map((call) => call.request.key).sort(),
      ['product:493607', 'product:730436', 'product:745582', 'product:795365'],
    );
    const retryManifest = await sql<{ retry_of: string | null; attempt: number; status: string }>`
      select manifest->>'retryOfRunId' as retry_of, attempt, status from run where id=${retry.runId!}::bigint
    `.execute(setup.db);
    assert.equal(retryManifest.rows[0]?.retry_of, regardRun.rows[0]?.id);
    assert.equal(retryManifest.rows[0]?.attempt, 2);
    assert.equal(retryManifest.rows[0]?.status, 'completed');
    const failedRunStillFailed = await sql<{ status: string; reason_code: string }>`
      select status, reason_code from run where id=${regardRun.rows[0]!.id}::bigint
    `.execute(setup.db);
    assert.equal(failedRunStillFailed.rows[0]?.status, 'failed');
    assert.equal(failedRunStillFailed.rows[0]?.reason_code, 'DNS');

    // Explicit retry of a held/completed run is denied before allocating an attempt.
    const runsBeforeDenied = await sql<{ count: number }>`select count(*)::int from run`.execute(setup.db);
    const denied = await runSim(setup, (session) =>
      retryFailedDailyRun(session, setup.ctx, { acquisition }, { runId: retry.runId! }),
    );
    assert.equal(denied.status, 'skipped');
    assert.equal(denied.reasonCode, 'RETRY_INELIGIBLE');
    assert.equal(denied.runId, null);
    const runsAfterDenied = await sql<{ count: number }>`select count(*)::int from run`.execute(setup.db);
    assert.equal(runsAfterDenied.rows[0]?.count, runsBeforeDenied.rows[0]?.count);
  } finally {
    await setup.cleanup();
  }

  // Internal transient retry consumes an extra reservation and still captures once.
  const internal = await setupSim({
    start: '2026-12-19T06:30:27.000Z',
    safetyPolicy: { ...FAST_SAFETY, maxDispatchesPerKey: 2, maxReservationsPerMoscowDate: 20 },
  });
  try {
    await enrollBoth(internal);
    let transientOnce = true;
    const acquisition = makeAcquisition((input) => {
      if (input.request.productId === '795365' && transientOnce) {
        transientOnce = false;
        return { kind: 'transport_error', code: 'TIMEOUT', bytesRead: null };
      }
      return pageBytes(input.request.productId).then((bytes) => responseBytes(input, bytes));
    });
    const result = await collect(internal, acquisition);
    assert.equal(result.results.find((row) => row.sourceKey === 'regard')?.status, 'review_required');
    const regardKeyEvents = await sql<{ phase: string; outcome: string | null; ordinal: number }>`
      select e.phase, e.outcome, e.ordinal from dispatch_event e
      join run r on r.id=e.run_id join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and e.request_key='product:795365' order by e.id
    `.execute(internal.db);
    assert.deepEqual(
      regardKeyEvents.rows.map((row) => [row.phase, row.outcome, row.ordinal]),
      [
        ['reserved', null, 1],
        ['outcome', 'transport_error', 1],
        ['reserved', null, 2],
        ['outcome', 'captured', 2],
      ],
    );
    const capturesFor795365 = await sql<{ count: number }>`
      select count(*)::int as count from capture c join run r on r.id=c.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and c.request_key='product:795365'
    `.execute(internal.db);
    assert.equal(Number(capturesFor795365.rows[0]?.count), 1);
    const regardReservations = await sql<{ count: number }>`
      select count(*)::int as count from dispatch_event e join run r on r.id=e.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and e.phase='reserved'
    `.execute(internal.db);
    assert.equal(Number(regardReservations.rows[0]?.count), 5);
  } finally {
    await internal.cleanup();
  }

  // Capacity equal to required keys allows a no-retry pass, but refuses an optional retry
  // that would consume the last unit needed by an untouched key.
  const noRetry = await setupSim({
    start: '2026-12-19T06:30:54.000Z',
    safetyPolicy: { ...FAST_SAFETY, maxDispatchesPerKey: 2, maxReservationsPerMoscowDate: 4 },
  });
  try {
    await enrollBoth(noRetry);
    let failOnce = true;
    const acquisition = makeAcquisition((input) => {
      if (input.request.productId === '795365' && failOnce) {
        failOnce = false;
        return { kind: 'transport_error', code: 'TIMEOUT', bytesRead: null };
      }
      return pageBytes(input.request.productId).then((bytes) => responseBytes(input, bytes));
    });
    const result = await collect(noRetry, acquisition);
    const regardResult = result.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardResult.status, 'failed');
    assert.equal(regardResult.reasonCode, 'TIMEOUT');
    const reservations = await sql<{ count: number }>`
      select count(*)::int as count from dispatch_event e join run r on r.id=e.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and e.phase='reserved'
    `.execute(noRetry.db);
    assert.equal(Number(reservations.rows[0]?.count), 1);
  } finally {
    await noRetry.cleanup();
  }
});

test('hard quarantine paths retain real status facts, preserve isolation and avoid registry poisoning', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.550Z' });
  try {
    await enrollBoth(setup);
    const acquisition = makeAcquisition((input) => {
      if (input.request.productId === '795365') {
        return responseBytes(input, Buffer.from('<html><body>challenge page</body></html>'));
      }
      if (input.request.productId === '2192810') {
        return responseBytes(input, Buffer.from('not found'), 404);
      }
      return pageBytes(input.request.productId).then((bytes) => responseBytes(input, bytes));
    });
    const result = await collect(setup, acquisition);
    const regard = result.results.find((row) => row.sourceKey === 'regard')!;
    const citilink = result.results.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(regard.status, 'quarantined');
    assert.equal(regard.reasonCode, 'HARD_GATE');
    assert.ok(regard.interpretationId);
    assert.equal(regard.publicationId, null);
    assert.equal(citilink.status, 'quarantined');
    assert.equal(citilink.reasonCode, 'HTTP_NOT_FOUND');
    assert.ok(citilink.interpretationId);
    assert.equal(citilink.publicationId, null);

    const runs = await sql<{
      source_key: string;
      status: string;
      reason_code: string;
      acquisition_completed_at: Date | null;
      captures: number;
      publications: number;
      observations: number;
      bindings: number;
      listings: number;
      sellers: number;
    }>`select src.key as source_key, r.status, r.reason_code, r.acquisition_completed_at,
        (select count(*)::int from capture c where c.run_id=r.id) as captures,
        (select count(*)::int from publication) as publications,
        (select count(*)::int from observation) as observations,
        (select count(*)::int from binding) as bindings,
        (select count(*)::int from listing) as listings,
        (select count(*)::int from seller) as sellers
      from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id order by src.key`.execute(setup.db);
    const regardRun = runs.rows.find((row) => row.source_key === 'regard')!;
    const citilinkRun = runs.rows.find((row) => row.source_key === 'citilink')!;
    // Regard has a complete 200-page selected set (malformed page) -> quarantined complete acquisition.
    assert.equal(regardRun.status, 'quarantined');
    assert.equal(regardRun.captures, 4);
    assert.ok(regardRun.acquisition_completed_at instanceof Date);
    // Citilink 404 stops acquisition early with real status and no invented captures.
    assert.equal(citilinkRun.status, 'quarantined');
    assert.equal(citilinkRun.captures, 0);
    assert.equal(citilinkRun.acquisition_completed_at, null);
    for (const row of runs.rows) {
      assert.equal(row.publications, 0);
      assert.equal(row.observations, 0);
      assert.equal(row.bindings, 0);
      assert.equal(row.listings, 0);
      assert.equal(row.sellers, 0);
    }
    const citilinkOutcome = await sql<{ outcome: string; reason_code: string; http_status: number; captures: number }>`
      select e.outcome, e.reason_code, e.http_status,
        (select count(*)::int from dispatch_event x where x.run_id=e.run_id and x.phase='reserved') as captures
      from dispatch_event e join run r on r.id=e.run_id join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='citilink' and e.phase='outcome'
    `.execute(setup.db);
    assert.equal(citilinkOutcome.rows[0]?.outcome, 'http_error');
    assert.equal(citilinkOutcome.rows[0]?.reason_code, 'HTTP_NOT_FOUND');
    assert.equal(citilinkOutcome.rows[0]?.http_status, 404);
    assert.equal(citilinkOutcome.rows[0]?.captures, 1);
  } finally {
    await setup.cleanup();
  }
});

test('disable hides offers immediately, repeated disable is idempotent, enable CAS and disabled collection refusal', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    // Disable citilink before collect: it is skipped with no attempt; regard proceeds independently.
    const disabledBefore = await disableSourceStandalone(setup.target.url, {
      sourceKey: 'citilink',
      actor: 'operator',
      reason: 'safety disable before opening',
      decidedAt: await setup.clock.wall(),
    });
    assert.equal(disabledBefore.changed, true);
    assert.equal(disabledBefore.enabled, false);
    const firstCollect = await collect(setup, makeAcquisition());
    const citilinkResult = firstCollect.results.find((row) => row.sourceKey === 'citilink')!;
    const regardResult = firstCollect.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(citilinkResult.status, 'skipped');
    assert.equal(citilinkResult.reasonCode, 'POLICY_DISABLED');
    assert.equal(citilinkResult.runId, null);
    assert.equal(regardResult.status, 'review_required');
    const citilinkRuns = await sql<{ count: number }>`
      select count(*)::int as count from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='citilink'
    `.execute(setup.db);
    assert.equal(Number(citilinkRuns.rows[0]?.count), 0);

    const statusDisabled = await getDailyStatus(setup.db, {
      origin: 'simulation',
      from: '2026-12-19',
      to: '2026-12-20',
      asOf: new Date('2026-12-19T07:00:00.000Z'),
    });
    const citilinkStatus = statusDisabled.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(citilinkStatus.enabledNow, false);
    assert.equal(citilinkStatus.derivedState, 'due_unattempted');
    assert.equal(citilinkStatus.windowState, 'open');
    assert.equal(citilinkStatus.suspensionIntervals.length > 0, true);
    assert.equal(citilinkStatus.suspensionKind, 'partial');

    // Repeated disable does not append a new decision or reset the suspension start.
    const repeatedDisable = await disableSourceStandalone(setup.target.url, {
      sourceKey: 'citilink',
      actor: 'operator',
      reason: 'repeat disable',
      decidedAt: new Date('2026-12-19T08:00:00.000Z'),
    });
    assert.equal(repeatedDisable.changed, false);
    assert.equal(repeatedDisable.decisionId, disabledBefore.decisionId);
    const disableDecisions = await sql<{ count: number }>`
      select count(*)::int as count from ledger_decision where action='disable'
    `.execute(setup.db);
    assert.equal(Number(disableDecisions.rows[0]?.count), 1);

    // Enable requires matching latest disable decision id (CAS), then citilink may collect today.
    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          enableSource(session, setup.ctx, {
            sourceKey: 'citilink',
            expectedDisableId: '999999',
            actor: 'operator',
            reason: 'stale enable',
          }),
        ),
      /latest disable decision|STALE_PREDECESSOR/,
    );
    const enabled = await runSim(setup, (session) =>
      enableSource(session, setup.ctx, {
        sourceKey: 'citilink',
        expectedDisableId: disabledBefore.decisionId!,
        actor: 'operator',
        reason: 'reauthorize',
      }),
    );
    assert.equal(enabled.status, 'enabled');
    assert.equal(enabled.changed, true);
    const secondCollect = await collect(setup, makeAcquisition());
    assert.equal(secondCollect.results.find((row) => row.sourceKey === 'citilink')?.status, 'review_required');
    assert.equal(secondCollect.results.find((row) => row.sourceKey === 'regard')?.reasonCode, 'ALREADY_ATTEMPTED');

    // Approve citilink, then disable it: shopping/provenance hides offers immediately.
    const citilinkRoot = await sql<{ id: string }>`
      select i.id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='citilink' and i.supersedes_id is null
    `.execute(setup.db);
    const approved = await approve(setup, citilinkRoot.rows[0]!.id);
    assert.equal(approved.status, 'published');
    const beforeHide = await getOffers(setup.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: new Date((await setup.clock.wall()).getTime() + 1000).toISOString(),
    });
    assert.deepEqual(
      beforeHide.groups.flatMap((group) => group.offers).map((offer) => offer.store.key),
      ['citilink'],
    );
    const hidden = await disableSourceStandalone(setup.target.url, {
      sourceKey: 'citilink',
      actor: 'operator',
      reason: 'immediate hide',
      decidedAt: await setup.clock.wall(),
    });
    assert.equal(hidden.changed, true);
    const afterHide = await getOffers(setup.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: new Date((await setup.clock.wall()).getTime() + 1000).toISOString(),
    });
    assert.equal(afterHide.groups.flatMap((group) => group.offers).length, 0);
    assert.equal(afterHide.coverage.configuredSources, 1);
    assert.equal(afterHide.coverage.publishedSources, 0);
    const provenanceHidden = await getOffersWithProvenance(
      setup.db,
      'ru-moscow',
      new Date((await setup.clock.wall()).getTime() + 1000).toISOString(),
    );
    assert.equal(provenanceHidden.length, 0);
    const durablePublication = await sql<{ count: number }>`
      select count(*)::int as count from publication where superseded_at is null
    `.execute(setup.db);
    assert.equal(Number(durablePublication.rows[0]?.count), 1);

    // Approval while disabled is refused; re-enable allows it.
    const regardRoot = await sql<{ id: string }>`
      select i.id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and i.supersedes_id is null
    `.execute(setup.db);
    const disabledRegard = await disableSourceStandalone(setup.target.url, {
      sourceKey: 'regard',
      actor: 'operator',
      reason: 'block approval',
      decidedAt: await setup.clock.wall(),
    });
    await assert.rejects(
      () => approve(setup, regardRoot.rows[0]!.id),
      /disabled|POLICY_DISABLED/,
    );
    const noDecision = await sql<{ count: number }>`
      select count(*)::int as count from ledger_decision d join source src on src.id=d.source_id
      where d.action='approve' and src.key='regard'
    `.execute(setup.db);
    assert.equal(Number(noDecision.rows[0]?.count), 0);
    await runSim(setup, (session) =>
      enableSource(session, setup.ctx, {
        sourceKey: 'regard',
        expectedDisableId: disabledRegard.decisionId!,
        actor: 'operator',
        reason: 'unblock approval',
      }),
    );
    const approvedRegard = await approve(setup, regardRoot.rows[0]!.id);
    assert.equal(approvedRegard.status, 'published');
  } finally {
    await setup.cleanup();
  }
});

test('lost commit acknowledgement and terminated writer session preserve committed facts and recover conservatively', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    await collect(setup, makeAcquisition());
    const regardRoot = await sql<{ id: string }>`
      select i.id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and i.supersedes_id is null
    `.execute(setup.db);

    // Approval commit is acknowledged by PostgreSQL, then the wrapper throws as if ack was lost.
    const lostAckDigest = (await inspectInterpretationForTest(setup, regardRoot.rows[0]!.id)).reviewDigest;
    let lostAck = true;
    await assert.rejects(
      () =>
        runSim(setup, async (session) => {
          const wrapped: WriterSession = {
            ...session,
            transaction: async (body) => {
              const value = await session.transaction(body);
              if (
                lostAck &&
                value &&
                typeof value === 'object' &&
                (value as { action?: unknown }).action === 'approve' &&
                (value as { status?: unknown }).status === 'published'
              ) {
                lostAck = false;
                throw new SessionError('commit_unknown', 'simulated lost commit acknowledgement');
              }
              return value;
            },
          };
          return reviewInterpretation(wrapped, setup.ctx, {
            action: 'approve',
            interpretationId: regardRoot.rows[0]!.id,
            actor: 'owner',
            reason: 'manual evidence approval',
            reviewDigest: lostAckDigest,
          });
        }),
      (error) => error instanceof SessionError && error.kind === 'commit_unknown',
    );
    const afterLostAck = await sql<{
      publications: number;
      approve_decisions: number;
      observations: number;
      new_interp: string | null;
      pub_id: string | null;
    }>`select
      (select count(*)::int from publication where superseded_at is null) as publications,
      (select count(*)::int from ledger_decision where action='approve') as approve_decisions,
      (select count(*)::int from observation) as observations,
      (select new_interpretation_id::text from ledger_decision where action='approve') as new_interp,
      (select new_publication_id::text from ledger_decision where action='approve') as pub_id
    `.execute(setup.db);
    assert.equal(afterLostAck.rows[0]?.publications, 1);
    assert.equal(afterLostAck.rows[0]?.approve_decisions, 1);
    assert.equal(afterLostAck.rows[0]?.observations, 4);
    // Next acknowledged retry returns the existing matching decision, no duplicate publication.
    const repeat = await approve(setup, regardRoot.rows[0]!.id, undefined, lostAckDigest);
    assert.equal(repeat.status, 'published');
    assert.equal(repeat.alreadyResolved, true);
    assert.equal(repeat.interpretationId, afterLostAck.rows[0]?.new_interp);
    assert.equal(repeat.publicationId, afterLostAck.rows[0]?.pub_id);
    const noDuplicate = await sql<{ publications: number; observations: number }>`
      select (select count(*)::int from publication) as publications,
             (select count(*)::int from observation) as observations
    `.execute(setup.db);
    assert.equal(noDuplicate.rows[0]?.publications, 1);
    assert.equal(noDuplicate.rows[0]?.observations, 4);
  } finally {
    await setup.cleanup();
  }

  const interrupted = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(interrupted);
    let startedResolve: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let aborted = false;
    const hanging = new ScriptedAcquisition(
      (input) =>
        new Promise((resolve) => {
          startedResolve();
          if (input.signal.aborted) {
            aborted = true;
            resolve({ kind: 'transport_error', code: 'ABORTED', bytesRead: null });
            return;
          }
          input.signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve({ kind: 'transport_error', code: 'ABORTED', bytesRead: null });
            },
            { once: true },
          );
        }),
    );
    const collectPromise = runWithWriterSession(
      interrupted.target.url,
      { requireSchema: true, expectedProfile: 'simulation', verifyClock: false },
      async (session) => collectDailyCurrentDay(session, interrupted.ctx, { acquisition: hanging }),
    );
    await started;
    const admin = createDb(interrupted.target.url);
    try {
      const pidRow = await sql<{ pid: number }>`
        select pid from pg_stat_activity
        where application_name = 'gpu-price-ledger-daily' and state = 'idle in transaction'
        limit 1
      `.execute(admin);
      const fallbackPid = await sql<{ pid: number }>`
        select pid from pg_stat_activity
        where application_name = 'gpu-price-ledger-daily'
        order by pid desc limit 1
      `.execute(admin);
      const ownerPid = pidRow.rows[0]?.pid ?? fallbackPid.rows[0]?.pid;
      assert.ok(ownerPid);
      await sql`select pg_terminate_backend(${ownerPid}::int)`.execute(admin);
    } finally {
      await closeDb(admin);
    }
    await assert.rejects(
      () => collectPromise,
      (error) => error instanceof SessionError && error.kind === 'owner_lost',
    );
    assert.equal(aborted, true);

    const beforeRecovery = await sql<{
      run_status: string;
      reservations: number;
      outcomes: number;
      publications: number;
    }>`select r.status as run_status,
        (select count(*)::int from dispatch_event e where e.run_id=r.id and e.phase='reserved') as reservations,
        (select count(*)::int from dispatch_event e where e.run_id=r.id and e.phase='outcome') as outcomes,
        (select count(*)::int from publication) as publications
      from run r`.execute(interrupted.db);
    assert.equal(beforeRecovery.rows[0]?.run_status, 'running');
    assert.equal(beforeRecovery.rows[0]?.reservations, 1);
    assert.equal(beforeRecovery.rows[0]?.outcomes, 0);
    assert.equal(beforeRecovery.rows[0]?.publications, 0);

    // Next invocation recovers exactly once, blocks the origin and does not auto-retry.
    const next = await collect(interrupted, makeAcquisition());
    assert.equal(next.recovered.length, 1);
    assert.equal(next.recovered[0]?.reasonCode, 'INTERRUPTED');
    assert.deepEqual(next.recovered[0]?.blockedOrigins, ['https://www.citilink.ru']);
    assert.equal(
      next.results.find((row) => row.sourceKey === 'citilink')?.reasonCode,
      'ALREADY_ATTEMPTED',
    );
    assert.equal(
      next.results.find((row) => row.sourceKey === 'regard')?.status,
      'review_required',
    );
    const recoveredRun = await sql<{
      id: string;
      status: string;
      reason_code: string;
      retryable: boolean;
      acquisition_completed_at: Date | null;
      unknown_outcomes: number;
      origin_block_decisions: number;
      blocked_at: Date | null;
      block_reason: string | null;
    }>`select r.id::text, r.status, r.reason_code, r.retryable, r.acquisition_completed_at,
        (select count(*)::int from dispatch_event e where e.run_id=r.id and e.outcome='unknown') as unknown_outcomes,
        (select count(*)::int from ledger_decision d where d.action='origin_block') as origin_block_decisions,
        (select blocked_at from origin_safety where origin='https://www.citilink.ru') as blocked_at,
        (select block_reason from origin_safety where origin='https://www.citilink.ru') as block_reason
      from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='citilink' and r.local_date='2026-12-19' and r.status='failed'`.execute(interrupted.db);
    assert.equal(recoveredRun.rows[0]?.reason_code, 'INTERRUPTED');
    assert.equal(recoveredRun.rows[0]?.retryable, false);
    assert.equal(recoveredRun.rows[0]?.acquisition_completed_at, null);
    assert.equal(recoveredRun.rows[0]?.unknown_outcomes, 1);
    assert.equal(recoveredRun.rows[0]?.origin_block_decisions, 1);
    assert.equal(recoveredRun.rows[0]?.block_reason, 'UNKNOWN_DISPATCH');
    const citilinkRunId = recoveredRun.rows[0]!.id;

    // Recovery is idempotent on subsequent invocations (no second unknown event/block).
    const third = await collect(interrupted, makeAcquisition());
    assert.equal(third.recovered.length, 0);
    const unknownCount = await sql<{ count: number }>`
      select count(*)::int as count from dispatch_event where run_id=${citilinkRunId}::bigint and outcome='unknown'
    `.execute(interrupted.db);
    assert.equal(Number(unknownCount.rows[0]?.count), 1);

    // Reviewed origin clear keeps reservation spend and Retry-After/next_allowed_at, then explicit retry works.
    const safetyBefore = await sql<{ next_allowed: Date | null; blocked_at: Date | null }>`
      select case when next_allowed_at='-infinity'::timestamptz then null else next_allowed_at end as next_allowed,
             blocked_at from origin_safety where origin='https://www.citilink.ru'
    `.execute(interrupted.db);
    const blockedToken = new Date(safetyBefore.rows[0]!.blocked_at!).toISOString();
    await assert.rejects(
      () =>
        runSim(interrupted, (session) =>
          clearOrigin(session, interrupted.ctx, {
            sourceKey: 'citilink',
            expectedBlockedAt: new Date(new Date(blockedToken).getTime() + 1).toISOString(),
            actor: 'operator',
            reason: 'stale token',
          }),
        ),
      /no longer matches|STALE_PREDECESSOR/,
    );
    const cleared = await runSim(interrupted, (session) =>
      clearOrigin(session, interrupted.ctx, {
        sourceKey: 'citilink',
        expectedBlockedAt: blockedToken,
        actor: 'operator',
        reason: 'reviewed origin clearance',
      }),
    );
    assert.equal(cleared.status, 'cleared');
    assert.equal(cleared.linkedReservationIds.length, 1);
    const safetyAfter = await sql<{ next_allowed: Date | null; blocked_at: Date | null; clears: number }>`
      select case when next_allowed_at='-infinity'::timestamptz then null else next_allowed_at end as next_allowed,
             blocked_at,
             (select count(*)::int from ledger_decision where action='origin_clear') as clears
      from origin_safety where origin='https://www.citilink.ru'
    `.execute(interrupted.db);
    assert.equal(safetyAfter.rows[0]?.blocked_at, null);
    assert.equal(safetyAfter.rows[0]?.clears, 1);
    assert.equal(
      safetyAfter.rows[0]?.next_allowed
        ? new Date(safetyAfter.rows[0].next_allowed).toISOString()
        : null,
      safetyBefore.rows[0]?.next_allowed ? new Date(safetyBefore.rows[0].next_allowed).toISOString() : null,
    );
    const retried = await runSim(interrupted, (session) =>
      retryFailedDailyRun(session, interrupted.ctx, { acquisition: makeAcquisition() }, { runId: citilinkRunId }),
    );
    assert.equal(retried.status, 'review_required');
    assert.equal(retried.attempt, 2);
  } finally {
    await interrupted.cleanup();
  }
});

test('PostgreSQL invariants reject immutable mutations, overlaps, malformed boundaries and cross-run evidence', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    await collect(setup, makeAcquisition());
    const rows = await sql<{
      regard_root: string;
      citilink_root: string;
      regard_run: string;
      citilink_run: string;
      capture_id: string;
      publication_count: number;
    }>`select
      (select i.id::text from interpretation i join run r on r.id=i.run_id join scope s on s.id=r.scope_id join source src on src.id=s.source_id where src.key='regard' and i.supersedes_id is null limit 1) as regard_root,
      (select i.id::text from interpretation i join run r on r.id=i.run_id join scope s on s.id=r.scope_id join source src on src.id=s.source_id where src.key='citilink' and i.supersedes_id is null limit 1) as citilink_root,
      (select r.id::text from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id where src.key='regard' limit 1) as regard_run,
      (select r.id::text from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id where src.key='citilink' limit 1) as citilink_run,
      (select c.id::text from capture c order by c.id limit 1) as capture_id,
      (select count(*)::int from publication) as publication_count
    `.execute(setup.db);
    assert.equal(rows.rows[0]?.publication_count, 0);
    const regardRoot = rows.rows[0]!.regard_root;
    const citilinkRoot = rows.rows[0]!.citilink_root;
    const regardRun = rows.rows[0]!.regard_run;
    const citilinkCapture = rows.rows[0]!.capture_id;

    const expectReject = async (
      fn: (trx: Transaction<Database>) => Promise<unknown>,
      pattern: RegExp,
    ) => {
      await assert.rejects(
        () =>
          setup.db.transaction().execute(async (trx) => {
            await fn(trx);
            throw new Error('operation unexpectedly succeeded');
          }),
        (error) => pattern.test(error instanceof Error ? error.message : String(error)),
      );
    };

    await expectReject(
      (trx) =>
        trx
          .updateTable('interpretation')
          .set({ quality_report: {} })
          .where('id', '=', regardRoot)
          .execute(),
      /invalid daily interpretation transition/,
    );
    await expectReject(
      (trx) =>
        trx.updateTable('capture').set({ status: 404 }).where('id', '=', citilinkCapture).execute(),
      /immutable daily capture/,
    );
    await expectReject(
      (trx) => trx.deleteFrom('capture').where('id', '=', citilinkCapture).execute(),
      /immutable daily capture/,
    );
    await expectReject(
      (trx) =>
        trx.updateTable('run').set({ manifest: {} }).where('id', '=', regardRun).execute(),
      /invalid daily attempt transition/,
    );
    await expectReject(
      (trx) => trx.deleteFrom('run').where('id', '=', regardRun).execute(),
      /cannot delete daily attempt/,
    );
    await expectReject(
      (trx) =>
        trx
          .updateTable('run')
          .set({ status: 'failed', reason_code: 'X', finished_at: new Date() })
          .where('id', '=', regardRun)
          .execute(),
      /invalid daily attempt transition/,
    );
    await expectReject(
      (trx) => sql`
        insert into daily_enrollment(scope_id, policy_id, starts_on, ends_before, timezone, boundary_digest,
          boundary, adapter_build, rules_version, catalog_version, created_by, reason)
        select scope_id, policy_id, '2026-12-20', null, timezone, boundary_digest, boundary,
          adapter_build, rules_version, catalog_version, 'test', 'overlap test'
        from daily_enrollment order by id limit 1
      `.execute(trx),
      /overlapping enrollment/,
    );
    await expectReject(
      async (trx) => {
        await sql`insert into source(key, store_name, homepage, enabled) values ('boundary-test','BT','https://bt.example',false)`.execute(trx);
        await sql`
          insert into source_policy(source_id, version, rights, trust_class, reviewed_at)
          values ((select id from source where key='boundary-test'), 1, 'test', 'B', now())
        `.execute(trx);
        await sql`
          insert into scope(source_id, market_id, locale, channel, assortment, boundary_version, active_from)
          values ((select id from source where key='boundary-test'), (select id from market limit 1),
                  'ru-RU','web','boundary-test',1,'2026-01-01T00:00:00Z')
        `.execute(trx);
        await sql`
          insert into daily_enrollment(scope_id, policy_id, starts_on, ends_before, timezone, boundary_digest,
            boundary, adapter_build, rules_version, catalog_version, created_by, reason)
          select (select id from scope where assortment='boundary-test'),
            (select id from source_policy where source_id=(select id from source where key='boundary-test')),
            '2027-01-01', null, timezone, boundary_digest,
            jsonb_set(boundary, '{expectedRequests}', (boundary->'expectedRequests') || jsonb_build_array(boundary->'expectedRequests'->0), true),
            adapter_build, rules_version, catalog_version, 'test', 'duplicate request test'
          from daily_enrollment e order by e.id limit 1
        `.execute(trx);
      },
      /invalid or duplicate required request/,
    );
    // Cross-run stage evidence inside a building daily interpretation is rejected.
    await expectReject(
      async (trx) => {
        const building = await trx
          .insertInto('interpretation')
          .values({
            run_id: regardRun,
            scope_id: (await trx.selectFrom('run').select('scope_id').where('id', '=', regardRun).executeTakeFirstOrThrow()).scope_id,
            scheduled_for: (await trx.selectFrom('run').select('scheduled_for').where('id', '=', regardRun).executeTakeFirstOrThrow()).scheduled_for,
            adapter_build: 'regard@1.0.0',
            rules_version: '1',
            catalog_version: '1',
            policy_id: (await trx.selectFrom('run').select('policy_id').where('id', '=', regardRun).executeTakeFirstOrThrow()).policy_id,
            created_at: new Date(),
            state: 'building',
            quality_report: {},
            supersedes_id: regardRoot,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const stage = await trx
          .insertInto('stage')
          .values({
            interpretation_id: building.id,
            row_key: 'cross-run-stage',
            payload: {},
            decision: 'review',
            reasons: [],
            binding_id: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('stage_evidence')
          .values({
            stage_id: stage.id,
            capture_id: citilinkCapture,
            locator: 'x',
            field_map: {},
          })
          .execute();
      },
      /cross-run or sealed stage evidence/,
    );

    // Approval / correction publication guard rejects pointer transfer and deletion.
    const approved = await approve(setup, regardRoot);
    assert.equal(approved.status, 'published');
    await expectReject(
      (trx) =>
        trx
          .updateTable('publication')
          .set({ interpretation_id: citilinkRoot })
          .where('id', '=', approved.publicationId!)
          .execute(),
      /cannot transfer a publication pointer/,
    );
    await expectReject(
      (trx) =>
        trx.deleteFrom('publication').where('id', '=', approved.publicationId!).execute(),
      /immutable daily publication/,
    );
    // Duplicate dispatch closure / edit of append-only ledger relations.
    await expectReject(
      (trx) =>
        trx
          .updateTable('dispatch_event')
          .set({ reason_code: 'TAMPERED' })
          .where('run_id', '=', regardRun)
          .where('phase', '=', 'outcome')
          .execute(),
      /append-only ledger relation/,
    );
    await expectReject(
      (trx) =>
        trx
          .updateTable('ledger_decision')
          .set({ reason: 'TAMPERED' })
          .where('action', '=', 'approve')
          .execute(),
      /append-only ledger relation/,
    );
    // Original facts remain intact after all rejected mutations.
    const intact = await sql<{
      publications: number;
      observations: number;
      captures: number;
      decisions: number;
    }>`select
      (select count(*)::int from publication) as publications,
      (select count(*)::int from observation) as observations,
      (select count(*)::int from capture) as captures,
      (select count(*)::int from ledger_decision where action='approve') as decisions
    `.execute(setup.db);
    assert.equal(intact.rows[0]?.publications, 1);
    assert.equal(intact.rows[0]?.observations, 4);
    assert.equal(intact.rows[0]?.captures, 8);
    assert.equal(intact.rows[0]?.decisions, 1);
  } finally {
    await setup.cleanup();
  }
});


test('strict production daily decoders: Regard quarantines for unverified region, Citilink holds baseline', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z', strictAdapters: true });
  try {
    await enrollBoth(setup);
    const result = await collect(setup, makeAcquisition());
    const regard = result.results.find((row) => row.sourceKey === 'regard')!;
    const citilink = result.results.find((row) => row.sourceKey === 'citilink')!;
    assert.equal(regard.status, 'quarantined');
    assert.equal(regard.publicationId, null);
    const regardInterp = await sql<{ state: string; quality_report: any }>`
      select i.state, i.quality_report from interpretation i
      where i.id = ${regard.interpretationId!}::bigint
    `.execute(setup.db);
    assert.equal(regardInterp.rows[0]?.state, 'quarantined');
    assert.ok(regardInterp.rows[0]?.quality_report.hardReasons.includes('REGION_EVIDENCE_UNVERIFIED'));

    assert.equal(citilink.status, 'review_required');
    assert.equal(citilink.publicationId, null);
    const citilinkInterp = await sql<{ state: string; quality_report: any }>`
      select i.state, i.quality_report from interpretation i
      where i.id = ${citilink.interpretationId!}::bigint
    `.execute(setup.db);
    assert.equal(citilinkInterp.rows[0]?.state, 'review_required');
    assert.ok(citilinkInterp.rows[0]?.quality_report.holdReasons.includes('BASELINE_REQUIRED'));

    // All four recognized Regard pages were retained as acquisition evidence despite quarantine.
    const captures = await sql<{ count: number }>`
      select count(*)::int as count from capture where run_id = (
        select run_id from interpretation where id = ${regard.interpretationId!}::bigint
      )
    `.execute(setup.db);
    assert.equal(Number(captures.rows[0]?.count), 4);
  } finally {
    await setup.cleanup();
  }
});

test('drift30 integer threshold and day-two 30% price movement hold', async () => {
  assert.equal(drift30('10000', '12999'), false);
  assert.equal(drift30('10000', '13000'), true);
  assert.equal(drift30('10000', '7001'), false);
  assert.equal(drift30('10000', '7000'), true);
  assert.equal(drift30('100000000000000000', '130000000000000000'), true);
  assert.equal(drift30('100000000000000000', '129999999999999999'), false);
  assert.equal(drift30('10000', '10000'), false);
  assert.throws(() => drift30('0', '100'));

  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    await collect(setup, makeAcquisition());
    const regardRoot = await sql<{ id: string }>`
      select i.id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' and i.supersedes_id is null
    `.execute(setup.db);
    assert.equal((await approve(setup, regardRoot.rows[0]!.id)).status, 'published');

    setup.clock.set('2026-12-20T06:30:00.000Z');
    const changed = makeAcquisition(async (input) => {
      let bytes = await pageBytes(input.request.productId);
      if (input.request.productId === '493607') {
        const html = Buffer.from(bytes).toString('utf8');
        const mutated = html.replace('"price": "119990.00"', '"price": "160000.00"');
        assert.notEqual(mutated, html);
        bytes = Buffer.from(mutated);
      }
      return responseBytes(input, bytes);
    });
    const dayTwo = await collect(setup, changed);
    const regardDay2 = dayTwo.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardDay2.status, 'review_required');
    assert.equal(regardDay2.publicationId, null);
    const quality = await sql<{ quality_report: any }>`
      select quality_report from interpretation where id = ${regardDay2.interpretationId!}::bigint
    `.execute(setup.db);
    assert.ok(quality.rows[0]?.quality_report.holdReasons.includes('PRICE_DRIFT_30'));
    assert.ok(
      quality.rows[0]?.quality_report.comparisons.some(
        (row: any) => row.boardSlug === 'asus-dual-rtx5060ti-o16g' && row.oldMinor === '11999000' && row.newMinor === '16000000',
      ),
    );
  } finally {
    await setup.cleanup();
  }
});

test('review digest binds evidence; unavailable evidence blocks approve but allows explicit idempotent reject', async () => {
  const setup = await setupSim({ start: '2026-12-19T06:30:00.000Z' });
  try {
    await enrollBoth(setup);
    await collect(setup, makeAcquisition());
    const citilinkRoot = await sql<{ id: string; run_id: string }>`
      select i.id::text, i.run_id::text from interpretation i join run r on r.id=i.run_id
      join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='citilink' and i.supersedes_id is null
    `.execute(setup.db);
    const interpretationId = citilinkRoot.rows[0]!.id;

    const clean = await runSim(setup, (session) =>
      inspectInterpretation(session, setup.ctx, { interpretationId }),
    );
    assert.equal(clean.canApprove, true);
    assert.equal(clean.canReject, true);
    assert.deepEqual(clean.originalHoldReasons, ['BASELINE_REQUIRED']);
    assert.match(clean.reviewDigest, /^[0-9a-f]{64}$/);

    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          reviewInterpretation(session, setup.ctx, {
            action: 'approve',
            interpretationId,
            actor: 'owner',
            reason: 'wrong digest',
            reviewDigest: '0'.repeat(64),
          }),
        ),
      /REVIEW_STALE|digest/i,
    );

    const evidenceRow = await sql<{ storage_key: string }>`
      select b.storage_key from capture c join blob b on b.sha256=c.body_hash
      where c.run_id = ${citilinkRoot.rows[0]!.run_id}::bigint order by c.id limit 1
    `.execute(setup.db);
    await rm(path.join(setup.evidenceDir, evidenceRow.rows[0]!.storage_key));

    const unavailable = await runSim(setup, (session) =>
      inspectInterpretation(session, setup.ctx, { interpretationId }),
    );
    assert.equal(unavailable.canApprove, false);
    assert.ok(unavailable.evidenceIntegrity.some((entry) => entry.status !== 'ok'));
    assert.notEqual(unavailable.reviewDigest, clean.reviewDigest);
    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          reviewInterpretation(session, setup.ctx, {
            action: 'approve',
            interpretationId,
            actor: 'owner',
            reason: 'approve with missing evidence',
            reviewDigest: unavailable.reviewDigest,
          }),
        ),
      /EVIDENCE_MISSING/,
    );

    const rejected = await runSim(setup, (session) =>
      reviewInterpretation(session, setup.ctx, {
        action: 'reject',
        interpretationId,
        actor: 'owner',
        reason: 'evidence no longer retained',
        reviewDigest: unavailable.reviewDigest,
      }),
    );
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.alreadyResolved, false);
    assert.equal(rejected.publicationId, null);
    assert.equal(rejected.interpretationId, interpretationId);
    assert.ok(rejected.decisionId);

    const repeat = await runSim(setup, (session) =>
      reviewInterpretation(session, setup.ctx, {
        action: 'reject',
        interpretationId,
        actor: 'owner',
        reason: 'evidence no longer retained',
        reviewDigest: unavailable.reviewDigest,
      }),
    );
    assert.equal(repeat.status, 'rejected');
    assert.equal(repeat.alreadyResolved, true);
    assert.equal(repeat.decisionId, rejected.decisionId);

    await assert.rejects(
      () =>
        runSim(setup, (session) =>
          reviewInterpretation(session, setup.ctx, {
            action: 'approve',
            interpretationId,
            actor: 'owner',
            reason: 'approve after reject',
            reviewDigest: unavailable.reviewDigest,
          }),
        ),
      /REVIEW_CONFLICT|incompatible disposition/,
    );

    const decisionRow = await sql<{
      action: string;
      new_interpretation_id: string | null;
      new_publication_id: string | null;
      review_digest: string | null;
      reject_count: number;
    }>`
      select action, new_interpretation_id::text, new_publication_id::text,
             detail->>'reviewDigest' as review_digest,
             (select count(*)::int from ledger_decision where action='reject') as reject_count
      from ledger_decision where action='reject' order by id limit 1
    `.execute(setup.db);
    assert.equal(decisionRow.rows[0]?.action, 'reject');
    assert.equal(decisionRow.rows[0]?.new_interpretation_id, null);
    assert.equal(decisionRow.rows[0]?.new_publication_id, null);
    assert.equal(decisionRow.rows[0]?.review_digest, unavailable.reviewDigest);
    assert.equal(decisionRow.rows[0]?.reject_count, 1);

    const status = await getDailyStatus(setup.db, {
      origin: 'simulation',
      from: '2026-12-19',
      to: '2026-12-20',
      asOf: new Date('2026-12-19T07:00:00.000Z'),
    });
    assert.equal(status.find((row) => row.sourceKey === 'citilink')?.derivedState, 'rejected');
  } finally {
    await setup.cleanup();
  }
});

test('owner override retries a non-retryable failed attempt and records a policy_change decision', async () => {
  const setup = await setupSim({
    start: '2026-12-19T06:30:00.000Z',
    safetyPolicy: { ...FAST_SAFETY, maxDispatchesPerKey: 1, maxReservationsPerMoscowDate: 20 },
  });
  try {
    await enrollBoth(setup);
    let failRegardOnce = true;
    const acquisition = makeAcquisition((input) => {
      if (input.request.productId === '795365' && failRegardOnce) {
        failRegardOnce = false;
        return { kind: 'transport_error', code: 'CONNECT', bytesRead: null, retryable: false };
      }
      return pageBytes(input.request.productId).then((bytes) => responseBytes(input, bytes));
    });
    const first = await collect(setup, acquisition);
    const regardResult = first.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardResult.status, 'failed');
    assert.equal(regardResult.reasonCode, 'CONNECT');
    const failedRun = await sql<{ id: string; retryable: boolean }>`
      select r.id::text, r.retryable from run r join scope s on s.id=r.scope_id join source src on src.id=s.source_id
      where src.key='regard' order by r.id desc limit 1
    `.execute(setup.db);
    assert.equal(failedRun.rows[0]?.retryable, false);

    const denied = await runSim(setup, (session) =>
      retryFailedDailyRun(session, setup.ctx, { acquisition }, { runId: failedRun.rows[0]!.id }),
    );
    assert.equal(denied.status, 'skipped');
    assert.equal(denied.reasonCode, 'RETRY_INELIGIBLE');

    const retried = await runSim(setup, (session) =>
      retryFailedDailyRun(
        session,
        setup.ctx,
        { acquisition },
        {
          runId: failedRun.rows[0]!.id,
          ownerOverride: { actor: 'owner', reason: 'manual retry after network recovery' },
        },
      ),
    );
    assert.equal(retried.status, 'review_required');
    assert.equal(retried.attempt, 2);
    assert.notEqual(retried.runId, failedRun.rows[0]?.id);
    const decisions = await sql<{ actor: string; reason: string; detail: unknown }>`
      select actor, reason, detail from ledger_decision where action='policy_change' order by id desc limit 1
    `.execute(setup.db);
    const decision = decisions.rows[0];
    assert.equal(decision?.actor, 'owner');
    assert.equal(decision?.reason, 'manual retry after network recovery');
    const detail = decision?.detail as Record<string, unknown>;
    assert.equal(detail.kind, 'owner_authorized_retry_override');
    assert.equal(detail.origin, 'https://www.regard.ru');
    assert.equal(detail.runId, failedRun.rows[0]?.id);
    assert.equal(detail.priorReasonCode, 'CONNECT');
    assert.ok(detail.priorNextAllowedAt === null || typeof detail.priorNextAllowedAt === 'string');
  } finally {
    await setup.cleanup();
  }
});
