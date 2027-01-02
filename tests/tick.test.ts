import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb, type Db } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import type { DailyContext } from '../src/domain/daily-clock.ts';
import type { Acquisition, DispatchInput, WireResult } from '../src/domain/daily-acquisition.ts';
import {
  disableSourceStandalone,
  endEnrollment,
  enrollSources,
  provisionReviewedLedger,
} from '../src/domain/daily-ledger.ts';
import { inspectInterpretation, reviewInterpretation } from '../src/domain/daily-review.ts';
import { initializeLiveEvidenceRoot } from '../src/domain/live-evidence.ts';
import { buildMarketConfig, type MarketConfig } from '../src/domain/market-config.ts';
import { needsAttention, tick, type MarketLedger } from '../src/domain/tick.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../src/domain/daily-simulation.ts';
import {
  SessionError,
  runWithWriterSession,
  type WriterSession,
  type WriterSessionResult,
} from '../src/domain/writer-session.ts';
import type { MarketKey } from '../src/markets.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { readCatalogs, readLock } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';
import { createFixtureDatabase, type DatabaseTarget } from '../scripts/lib/embedded-db.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';
import { fixturePageBytes } from './helpers/scenario.ts';
import { LEDGER_TEST_KEYS } from './helpers/us-fixtures.ts';
import { usFixtureBytes } from './helpers/us-scenario.ts';

function bumpedConfig(
  marketKey: MarketKey,
  keys: readonly string[],
  key: string,
  release: number,
): MarketConfig {
  const catalogs = readCatalogs();
  const committed = readLock();
  const sources = SOURCES.map((source) => (source.key === key ? { ...source, release } : source));
  const selected = sources.filter(
    (source) => source.market === marketKey && keys.includes(source.key),
  );
  const lock: Record<string, string> = {};
  for (const item of releasesOf(selected, catalogs)) {
    const id = `${item.key}@${item.release}`;
    lock[id] = committed[id] ?? item.contractDigest;
  }
  return buildMarketConfig(marketKey, { sources: selected, catalogs, lock });
}

async function marketFixtureBytes(marketKey: MarketKey, productId: string): Promise<Uint8Array> {
  if (marketKey === 'us-online') return usFixtureBytes(productId);
  if (marketKey === 'tw-online') return readFile(path.resolve('fixtures/sources/intl/pages/sinya-221664.html'));
  if (marketKey === 'kr-online') return readFile(path.resolve('fixtures/sources/intl/pages/compuzone-1272554.html'));
  if (marketKey === 'jp-online') {
    return readFile(
      path.resolve(
        productId === 'IC648159'
          ? 'fixtures/sources/intl/pages/dospara-IC648159.html'
          : 'fixtures/sources/intl/pages/pckoubou-1141787.html',
      ),
    );
  }
  if (productId === '758716') {
    return readFile(path.resolve('fixtures/sources/kns/pages/2026-12-21/product-758716.html'));
  }
  return fixturePageBytes(productId);
}

const DEFAULT_KEYS: Record<MarketKey, readonly string[]> = {
  'ru-moscow': ['regard', 'citilink'],
  'us-online': LEDGER_TEST_KEYS,
  'tw-online': ['sinya'],
  'kr-online': ['compuzone'],
  'jp-online': ['pckoubou', 'dospara'],
};

const DEFAULT_START: Record<MarketKey, string> = {
  'ru-moscow': '2031-03-01T06:30:00.000Z',
  'us-online': '2026-12-20T15:00:00.000Z',
  'tw-online': '2026-12-29T02:00:00.000Z',
  'kr-online': '2026-12-29T01:30:00.000Z',
  'jp-online': '2026-12-29T01:00:00.000Z',
};

interface Harness {
  marketKey: MarketKey;
  target: DatabaseTarget;
  db: Db;
  evidenceDir: string;
  config: MarketConfig;
  clock: SimulationClock;
  acquisition: ScriptedAcquisition;
  profile: 'simulation' | 'live';
  ctx(overrides?: { config?: MarketConfig; clock?: SimulationClock }): DailyContext;
  ledger(overrides?: {
    config?: MarketConfig;
    acquisition?: Acquisition;
    clock?: SimulationClock;
  }): MarketLedger;
  run<T>(
    fn: (session: WriterSession, ctx: DailyContext) => Promise<T>,
    options?: { config?: MarketConfig },
  ): Promise<T>;
  cleanup(): Promise<void>;
}

async function createHarness(options: {
  marketKey: MarketKey;
  keys?: readonly string[];
  start?: string;
  profile?: 'simulation' | 'live';
  provision?: boolean;
  acquisitionHandler?: (input: DispatchInput, callIndex: number) => Promise<WireResult> | WireResult;
}): Promise<Harness> {
  const { marketKey } = options;
  const profile = options.profile ?? 'simulation';
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const keys = options.keys ?? DEFAULT_KEYS[marketKey];
    const config = await loadTestMarketConfig(marketKey, keys);
    const clock = new SimulationClock(options.start ?? DEFAULT_START[marketKey]);
    let callIndex = 0;
    const acquisition = new ScriptedAcquisition(async (input) => {
      callIndex += 1;
      if (options.acquisitionHandler) return options.acquisitionHandler(input, callIndex);
      return responseBytes(input, await marketFixtureBytes(marketKey, input.request.productId));
    });
    const ctxFor = (cfg: MarketConfig = config, ledClock: SimulationClock = clock): DailyContext => ({
      profile,
      clock: ledClock,
      config: cfg,
      evidenceDir,
    });
    if (options.provision ?? true) {
      const opened = await runWithWriterSession(
        target.url,
        { requireSchema: true, verifyClock: false },
        (session) =>
          provisionReviewedLedger(session, ctxFor(), {
            actor: 'test',
            reason: `tick ${marketKey} fixture`,
          }),
      );
      if (opened.busy) throw new Error('unexpected busy during tick fixture provision');
      if (profile === 'live') {
        const bound = await runWithWriterSession(
          target.url,
          { requireSchema: true, verifyClock: false, expectedProfile: 'live' },
          (session) =>
            initializeLiveEvidenceRoot(session, ctxFor(), {
              actor: 'test',
              reason: 'tick live evidence',
            }),
        );
        if (bound.busy) throw new Error('unexpected busy during tick evidence init');
      }
    }
    const run = async <T>(
      fn: (session: WriterSession, ctx: DailyContext) => Promise<T>,
      runOptions: { config?: MarketConfig } = {},
    ): Promise<T> => {
      const cfg = runOptions.config ?? config;
      const opened = await runWithWriterSession(
        target.url,
        {
          requireSchema: true,
          verifyClock: false,
          expectedProfile: profile,
          expectedProvisionDigest: cfg.provisionDigest,
        },
        (session) => fn(session, ctxFor(cfg)),
      );
      if (opened.busy) throw new Error('unexpected busy writer session');
      return opened.value;
    };
    return {
      marketKey,
      target,
      db,
      evidenceDir,
      config,
      clock,
      acquisition,
      profile,
      ctx(overrides = {}) {
        return ctxFor(overrides.config ?? config, overrides.clock ?? clock);
      },
      ledger(overrides = {}) {
        const cfg = overrides.config ?? config;
        const ledClock = overrides.clock ?? clock;
        return {
          config: cfg,
          acquisition: overrides.acquisition ?? acquisition,
          open: <T>(body: (session: WriterSession, ctx: DailyContext) => Promise<T>) =>
            runWithWriterSession(
              target.url,
              {
                requireSchema: true,
                verifyClock: false,
                expectedProfile: profile,
                expectedProvisionDigest: cfg.provisionDigest,
              },
              (session) => body(session, ctxFor(cfg, ledClock)),
            ),
        };
      },
      run,
      async cleanup() {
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

function runDaily(
  args: string[],
  env: Record<string, string>,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/daily.ts', ...args], {
      cwd: path.resolve('.'),
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

test('disabled source stays disabled through a new release', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow', keys: ['regard'] });
  try {
    await disableSourceStandalone(h.target.url, {
      sourceKey: 'regard',
      actor: 'operator',
      reason: 'kill-switch test',
    });
    const bumped = bumpedConfig('ru-moscow', ['regard'], 'regard', 4);
    const reports = await tick([h.ledger({ config: bumped })]);
    const report = reports[0]!;
    assert.deepEqual(report.admitted, ['regard@4']);
    assert.equal(report.sources.length, 1);
    const source = report.sources[0]!;
    assert.equal(source.key, 'regard');
    assert.equal(source.outcome, 'stopped');
    assert.equal(source.detail, 'POLICY_DISABLED');
    assert.equal(source.interpretationId, undefined);
    assert.equal(needsAttention(source), false);
    assert.equal(h.acquisition.calls.length, 0);
    const row = await sql<{ enabled: boolean }>`select enabled from source where key = 'regard'`.execute(h.db);
    assert.equal(row.rows[0]?.enabled, false);
    const releases = await sql<{ release: number }>`
      select release from source_release where source_key = 'regard' order by release
    `.execute(h.db);
    assert.deepEqual(releases.rows.map((item) => Number(item.release)), [3, 4]);
  } finally {
    await h.cleanup();
  }
});

test('first tick pass enrolls and holds; second is done_today with no new dispatch', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow' });
  try {
    const first = await tick([h.ledger()]);
    assert.equal(first.length, 1);
    const report = first[0]!;
    assert.equal(report.market, 'ru-moscow');
    assert.deepEqual([...report.admitted].sort(), ['citilink@2', 'regard@3']);
    assert.deepEqual(report.sources.map((item) => item.key).sort(), ['citilink', 'regard']);
    for (const source of report.sources) {
      assert.equal(source.outcome, 'held', JSON.stringify(source));
      assert.ok(source.detail === 'REVIEW_REQUIRED' || source.detail === 'HARD_GATE', JSON.stringify(source));
      assert.ok(source.runId);
      assert.ok(source.interpretationId);
    }
    const callsAfterFirst = h.acquisition.calls.length;
    assert.equal(callsAfterFirst, 8);
    const enrollments = await sql<{ count: number; opens_local: string }>`
      select count(*)::int as count, min(to_char(opens_local, 'HH24:MI:SS')) as opens_local from daily_enrollment
    `.execute(h.db);
    assert.equal(enrollments.rows[0]?.count, 2);
    assert.equal(enrollments.rows[0]?.opens_local, '00:00:00');
    const runs = await sql<{ count: number }>`select count(*)::int as count from run`.execute(h.db);
    assert.equal(runs.rows[0]?.count, 2);

    const second = await tick([h.ledger()]);
    const secondReport = second[0]!;
    assert.deepEqual(secondReport.admitted, []);
    for (const source of secondReport.sources) {
      assert.equal(source.outcome, 'done_today', JSON.stringify(source));
      assert.equal(source.detail, 'ALREADY_ATTEMPTED');
      assert.ok(source.runId);
      assert.equal(source.interpretationId, undefined);
    }
    assert.equal(h.acquisition.calls.length, callsAfterFirst);
    const secondEnrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(h.db);
    assert.equal(secondEnrollments.rows[0]?.count, 2);
    const secondRuns = await sql<{ count: number }>`select count(*)::int as count from run`.execute(h.db);
    assert.equal(secondRuns.rows[0]?.count, 2);
  } finally {
    await h.cleanup();
  }
});

test('approved baseline publishes next day', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow', keys: ['citilink'] });
  try {
    const dayOne = await tick([h.ledger()]);
    const held = dayOne[0]!.sources[0]!;
    assert.equal(held.outcome, 'held');
    assert.equal(held.detail, 'REVIEW_REQUIRED');
    const interpretationId = held.interpretationId!;
    const approved = await h.run(async (session, ctx) => {
      const inspection = await inspectInterpretation(session, ctx, { interpretationId });
      return reviewInterpretation(session, ctx, {
        action: 'approve',
        interpretationId,
        actor: 'owner',
        reason: 'tick baseline approval',
        reviewDigest: inspection.reviewDigest,
      });
    });
    assert.equal(approved.status, 'published');
    const callsAfterDayOne = h.acquisition.calls.length;
    assert.equal(callsAfterDayOne, 4);

    h.clock.set('2031-03-02T06:30:00.000Z');
    const dayTwo = await tick([h.ledger()]);
    const report = dayTwo[0]!;
    assert.deepEqual(report.admitted, []);
    const published = report.sources[0]!;
    assert.equal(published.outcome, 'published', JSON.stringify(published));
    assert.equal(published.detail, 'PUBLISHED');
    assert.ok(published.interpretationId);
    assert.notEqual(published.interpretationId, interpretationId);
    assert.equal(h.acquisition.calls.length, callsAfterDayOne + 4);
    const enrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(h.db);
    assert.equal(enrollments.rows[0]?.count, 1);
    const publications = await sql<{ count: number }>`
      select count(*)::int as count from publication
    `.execute(h.db);
    assert.equal(publications.rows[0]?.count, 2);
  } finally {
    await h.cleanup();
  }
});

test('before opening is not_due', async () => {
  const h = await createHarness({
    marketKey: 'ru-moscow',
    keys: ['regard'],
    start: '2031-03-01T05:00:00.000Z',
  });
  try {
    await h.run((session, ctx) =>
      enrollSources(session, ctx, {
        start: '2031-03-01',
        endBefore: null,
        sourceKey: 'regard',
        opensLocal: '09:00',
        actor: 'test',
        reason: 'enroll with a non-default 09:00 opening',
      }),
    );
    const reports = await tick([h.ledger()]);
    const report = reports[0]!;
    assert.deepEqual(report.admitted, []);
    const source = report.sources[0]!;
    assert.equal(source.outcome, 'not_due');
    assert.equal(source.detail, 'PRE_OPEN');
    assert.equal(source.runId, undefined);
    assert.equal(source.interpretationId, undefined);
    assert.equal(needsAttention(source), false);
    assert.equal(h.acquisition.calls.length, 0);
    const runs = await sql<{ count: number }>`select count(*)::int as count from run`.execute(h.db);
    assert.equal(runs.rows[0]?.count, 0);
    const enrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(h.db);
    assert.equal(enrollments.rows[0]?.count, 1);
  } finally {
    await h.cleanup();
  }
});

test('SessionError on one source leaves the rest running', async () => {
  const h = await createHarness({
    marketKey: 'ru-moscow',
    acquisitionHandler: async (input) => {
      if (input.request.url.includes('www.regard.ru')) {
        throw new SessionError('owner_lost', 'simulated session loss');
      }
      return responseBytes(input, await fixturePageBytes(input.request.productId));
    },
  });
  try {
    const reports = await tick([h.ledger()]);
    const report = reports[0]!;
    assert.deepEqual([...report.admitted].sort(), ['citilink@2', 'regard@3']);
    const byKey = new Map(report.sources.map((item) => [item.key, item]));
    const regard = byKey.get('regard')!;
    const citilink = byKey.get('citilink')!;
    assert.equal(regard.outcome, 'gap');
    assert.equal(regard.detail, 'SESSION_LOST');
    assert.equal(regard.interpretationId, undefined);
    assert.equal(citilink.outcome, 'held');
    assert.equal(citilink.detail, 'REVIEW_REQUIRED');
    assert.ok(citilink.interpretationId);
    assert.equal(h.acquisition.calls.length, 5);
    const completed = await sql<{ key: string; status: string }>`
      select src.key, r.status
      from run r
      join scope s on s.id = r.scope_id
      join source src on src.id = s.source_id
      where r.status = 'completed'
    `.execute(h.db);
    assert.deepEqual(completed.rows.map((row) => row.key), ['citilink']);
  } finally {
    await h.cleanup();
  }
});

test('a busy market leaves the other running', async () => {
  const ru = await createHarness({ marketKey: 'ru-moscow', keys: ['regard'] });
  const us = await createHarness({ marketKey: 'us-online', keys: ['beachaudio'] });
  let releaseHold: () => void = () => {};
  let markEntered: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const holding = runWithWriterSession(
    ru.target.url,
    { requireSchema: true, verifyClock: false, expectedProfile: 'simulation' },
    async () => {
      markEntered();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
    },
  );
  try {
    await entered;
    const reports = await tick([ru.ledger(), us.ledger()]);
    assert.deepEqual(reports.map((item) => item.market), ['ru-moscow', 'us-online']);
    const ruReport = reports[0]!;
    const usReport = reports[1]!;
    assert.deepEqual(ruReport.admitted, []);
    assert.deepEqual(ruReport.sources, [{ key: 'regard', outcome: 'gap', detail: 'WRITER_BUSY' }]);
    assert.deepEqual(usReport.admitted, ['beachaudio@1']);
    assert.equal(usReport.sources.length, 1);
    const usSource = usReport.sources[0]!;
    assert.equal(usSource.key, 'beachaudio');
    assert.equal(usSource.outcome, 'held');
    assert.ok(usSource.interpretationId);
    assert.equal(ru.acquisition.calls.length, 0);
    const ruEnrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(ru.db);
    assert.equal(ruEnrollments.rows[0]?.count, 0);
    assert.equal(us.acquisition.calls.length, 1);
  } finally {
    releaseHold();
    await holding;
    await ru.cleanup();
    await us.cleanup();
  }
});

test('ended enrollment stays ended', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow', keys: ['regard'] });
  try {
    const dayOne = await tick([h.ledger()]);
    assert.equal(dayOne[0]!.sources[0]!.outcome, 'held');
    const callsAfterDayOne = h.acquisition.calls.length;
    const enrollment = await sql<{ id: string }>`
      select id::text as id from daily_enrollment
    `.execute(h.db);
    const enrollmentId = enrollment.rows[0]!.id;
    const ended = await h.run((session, ctx) =>
      endEnrollment(session, ctx, {
        enrollmentId,
        endBefore: '2031-03-02',
        actor: 'test',
        reason: 'end enrollment before day two',
      }),
    );
    assert.equal(ended.status, 'ended');
    h.clock.set('2031-03-02T06:30:00.000Z');
    const reports = await tick([h.ledger()]);
    const report = reports[0]!;
    assert.deepEqual(report.admitted, []);
    const source = report.sources[0]!;
    assert.equal(source.outcome, 'not_due');
    assert.equal(source.detail, 'NOT_ENROLLED');
    assert.equal(source.runId, undefined);
    assert.equal(h.acquisition.calls.length, callsAfterDayOne);
    const enrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(h.db);
    assert.equal(enrollments.rows[0]?.count, 1);
  } finally {
    await h.cleanup();
  }
});

test('source added after provisioning is enrolled', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow', keys: ['regard'] });
  try {
    const first = await tick([h.ledger()]);
    assert.deepEqual(first[0]!.admitted, ['regard@3']);
    assert.equal(first[0]!.sources[0]!.outcome, 'held');
    const addedConfig = await loadTestMarketConfig('ru-moscow', ['regard', 'citilink']);
    const second = await tick([h.ledger({ config: addedConfig })]);
    const report = second[0]!;
    assert.deepEqual(report.admitted, ['citilink@2']);
    const byKey = new Map(report.sources.map((item) => [item.key, item]));
    assert.equal(byKey.get('regard')?.outcome, 'done_today');
    assert.equal(byKey.get('citilink')?.outcome, 'held');
    assert.ok(byKey.get('citilink')?.interpretationId);
    assert.equal(h.acquisition.calls.length, 8);
    const sources = await sql<{ key: string }>`
      select key from source order by key
    `.execute(h.db);
    assert.deepEqual(sources.rows.map((row) => row.key), ['citilink', 'regard']);
    const enrollments = await sql<{ count: number }>`
      select count(*)::int as count from daily_enrollment
    `.execute(h.db);
    assert.equal(enrollments.rows[0]?.count, 2);
  } finally {
    await h.cleanup();
  }
});

test('live-profile release switch starts tomorrow', async () => {
  const h = await createHarness({ marketKey: 'ru-moscow', keys: ['regard'], profile: 'live' });
  try {
    const enrolled = await h.run((session, ctx) =>
      enrollSources(session, ctx, {
        start: '2031-03-01',
        endBefore: null,
        actor: 'test',
        reason: 'enroll release 1',
      }),
    );
    assert.equal(enrolled.items[0]?.release, 3);
    const bumped = bumpedConfig('ru-moscow', ['regard'], 'regard', 4);
    const reports = await tick([h.ledger({ config: bumped })]);
    const report = reports[0]!;
    assert.deepEqual(report.admitted, ['regard@4']);
    const source = report.sources[0]!;
    assert.equal(source.outcome, 'stopped');
    assert.equal(source.detail, 'RELEASE_SUPERSEDED');
    assert.equal(h.acquisition.calls.length, 0);
    const enrollments = await sql<{
      starts_on: string;
      ends_before: string | null;
      boundary_version: number;
    }>`
      select to_char(e.starts_on, 'YYYY-MM-DD') as starts_on,
        case when e.ends_before is null then null else to_char(e.ends_before, 'YYYY-MM-DD') end as ends_before,
        s.boundary_version
      from daily_enrollment e
      join scope s on s.id = e.scope_id
      order by e.starts_on
    `.execute(h.db);
    assert.deepEqual(
      enrollments.rows.map((row) => [row.starts_on, row.ends_before, Number(row.boundary_version)]),
      [
        ['2031-03-01', '2031-03-02', 3],
        ['2031-03-02', null, 4],
      ],
    );
    const runs = await sql<{ count: number }>`select count(*)::int as count from run`.execute(h.db);
    assert.equal(runs.rows[0]?.count, 0);
  } finally {
    await h.cleanup();
  }
});

test('an error message containing a URL never reaches detail', async () => {
  const config = await loadTestMarketConfig('ru-moscow', ['regard']);
  const secret = 'postgres://user:supersecret@db.internal:5432/ledger?sslmode=require';
  const ledger: MarketLedger = {
    config,
    acquisition: new ScriptedAcquisition(() => {
      throw new Error('dispatch must not run');
    }),
    open: async <T>(): Promise<WriterSessionResult<T>> => {
      throw new Error(`connection failed for ${secret}`);
    },
  };
  const reports = await tick([ledger]);
  const report = reports[0]!;
  assert.deepEqual(report.admitted, []);
  assert.equal(report.sources.length, 1);
  const source = report.sources[0]!;
  assert.equal(source.outcome, 'gap');
  assert.equal(source.detail, 'INTERNAL_ERROR');
  assert.equal(needsAttention(source), true);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes('supersecret'));
  assert.ok(!serialized.includes('db.internal'));
});

test('spawned daily tick exits 4 without per-market env, and with two migrated but unprovisioned databases reports WRONG_PROFILE gaps with exit 2 and no network', async () => {
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    GPU_LEDGER_HOST_LOCK_PORT: '0',
  };
  const missing = await runDaily(['tick'], baseEnv);
  assert.equal(missing.exitCode, 4, missing.stderr);
  const failure = JSON.parse(missing.stdout) as { status: string; code: string };
  assert.equal(failure.status, 'error');
  assert.equal(failure.code, 'ENV_REQUIRED');

  const us = await createFixtureDatabase();
  const ru = await createFixtureDatabase();
  const tw = await createFixtureDatabase();
  const kr = await createFixtureDatabase();
  const jp = await createFixtureDatabase();
  const usDb = createDb(us.url);
  const ruDb = createDb(ru.url);
  const twDb = createDb(tw.url);
  const krDb = createDb(kr.url);
  const jpDb = createDb(jp.url);
  const usEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-us-evidence-'));
  const ruEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-ru-evidence-'));
  const twEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-tw-evidence-'));
  const krEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-kr-evidence-'));
  const jpEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-jp-evidence-'));
  try {
    await migrateToLatest(usDb, path.resolve('db/migrations'));
    await migrateToLatest(ruDb, path.resolve('db/migrations'));
    await migrateToLatest(twDb, path.resolve('db/migrations'));
    await migrateToLatest(krDb, path.resolve('db/migrations'));
    await migrateToLatest(jpDb, path.resolve('db/migrations'));
    const result = await runDaily(['tick'], {
      ...baseEnv,
      GPU_LEDGER_US_DATABASE_URL: us.url,
      GPU_LEDGER_RU_DATABASE_URL: ru.url,
      GPU_LEDGER_TW_DATABASE_URL: tw.url,
      GPU_LEDGER_KR_DATABASE_URL: kr.url,
      GPU_LEDGER_JP_DATABASE_URL: jp.url,
      GPU_LEDGER_US_EVIDENCE_DIR: usEvidence,
      GPU_LEDGER_RU_EVIDENCE_DIR: ruEvidence,
      GPU_LEDGER_TW_EVIDENCE_DIR: twEvidence,
      GPU_LEDGER_KR_EVIDENCE_DIR: krEvidence,
      GPU_LEDGER_JP_EVIDENCE_DIR: jpEvidence,
    });
    assert.equal(result.exitCode, 2, `${result.stderr}\n${result.stdout}`);
    const body = JSON.parse(result.stdout) as {
      status: string;
      command: string;
      sheet: string;
      reports: Array<{
        market: string;
        admitted: string[];
        sources: Array<{ key: string; outcome: string; detail?: string }>;
      }>;
    };
    assert.equal(body.command, 'tick');
    assert.equal(body.status, 'partial');
    assert.equal(body.sheet, 'not_due');
    assert.deepEqual(body.reports.map((report) => report.market), ['us-online', 'ru-moscow', 'tw-online', 'kr-online', 'jp-online']);
    assert.ok(body.reports.every((report) => report.admitted.length === 0));
    const sources = body.reports.flatMap((report) => report.sources);
    assert.equal(sources.length, SOURCES.length);
    for (const source of sources) {
      assert.equal(source.outcome, 'gap', JSON.stringify(source));
      assert.equal(source.detail, 'WRONG_PROFILE', JSON.stringify(source));
    }
    assert.ok(!result.stdout.includes(us.url));
    assert.ok(!result.stdout.includes(ru.url));
  } finally {
    await closeDb(usDb);
    await closeDb(ruDb);
    await closeDb(twDb);
    await closeDb(krDb);
    await closeDb(jpDb);
    await us.stop();
    await ru.stop();
    await tw.stop();
    await kr.stop();
    await jp.stop();
    await rm(usEvidence, { recursive: true, force: true });
    await rm(ruEvidence, { recursive: true, force: true });
    await rm(twEvidence, { recursive: true, force: true });
    await rm(krEvidence, { recursive: true, force: true });
    await rm(jpEvidence, { recursive: true, force: true });
  }
});
