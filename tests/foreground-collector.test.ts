import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import type { DailyContext } from '../src/domain/daily-clock.ts';
import { collectDailyCurrentDay } from '../src/domain/daily-collect.ts';
import { DailyError } from '../src/domain/errors.ts';
import { enrollSources, provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { initializeLiveEvidenceRoot } from '../src/domain/live-evidence.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { ScriptedAcquisition, SimulationClock } from '../src/domain/daily-simulation.ts';
import {
  runWithWriterSession,
  SessionError,
  type ConnectablePgClient,
} from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { createSimulationScenario } from './helpers/scenario.ts';
import { makeFixtureAcquisition } from './helpers/scenario.ts';

interface ControlledBehavior {
  stall?: (text: string) => boolean;
  afterCommitError?: Error;
  reject?: (text: string) => Error | null;
}

class ControlledPgClient implements ConnectablePgClient {
  readonly inner: pg.Client;
  readonly queries: string[] = [];
  endCalls = 0;
  private readonly behavior: ControlledBehavior;

  constructor(config: pg.ClientConfig, behavior: ControlledBehavior) {
    this.inner = new pg.Client(config);
    this.behavior = behavior;
  }

  get connection() {
    return (this.inner as unknown as { connection: unknown }).connection;
  }

  connect(): Promise<void> {
    return this.inner.connect();
  }

  on(event: 'error', listener: (error: Error) => void): unknown {
    return (this.inner as unknown as { on(event: string, listener: (error: Error) => void): unknown }).on(
      event,
      listener,
    );
  }

  end(): Promise<void> {
    this.endCalls += 1;
    return this.inner.end();
  }

  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<R>> {
    this.queries.push(text);
    const rejected = this.behavior.reject?.(text) ?? null;
    if (rejected) return Promise.reject(rejected);
    if (this.behavior.stall?.(text)) return new Promise<pg.QueryResult<R>>(() => {});
    const afterCommit = this.behavior.afterCommitError;
    if (afterCommit && text.trim().toLowerCase() === 'commit') {
      return this.inner.query<R>(text, params).then(() => {
        throw afterCommit;
      });
    }
    return this.inner.query<R>(text, params);
  }
}

async function waitForCount(
  query: () => Promise<number>,
  expected: number,
  label: string,
): Promise<void> {
  let last = Number.NaN;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    last = await query();
    if (last === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(last, expected, label);
}

function runStalledChild(databaseUrl: string): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const writerUrl = pathToFileURL(path.resolve('src/domain/writer-session.ts')).href;
  const kyselyUrl = pathToFileURL(path.resolve('node_modules/kysely/dist/index.js')).href;
  const code = `
import { runWithWriterSession, SessionError } from ${JSON.stringify(writerUrl)};
import { sql } from ${JSON.stringify(kyselyUrl)};
const started = Date.now();
try {
  await runWithWriterSession(process.env.DATABASE_URL, {
    requireSchema: false,
    verifyClock: false,
    queryTimeoutMs: 150,
  }, async (session) => {
    await sql\`select pg_sleep(60)\`.execute(session.db);
  });
  console.error('unexpected success');
  process.exitCode = 3;
} catch (error) {
  if (error instanceof SessionError && error.kind === 'owner_lost') {
    process.stdout.write(JSON.stringify({ elapsedMs: Date.now() - started }));
    process.exitCode = 0;
  } else {
    console.error(error instanceof Error ? error.name + ':' + error.message : String(error));
    process.exitCode = 4;
  }
}
`;
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? '',
      DATABASE_URL: databaseUrl,
    };
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: path.resolve('.'),
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 8_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

test('established silent client: query deadline poisons before lock and through Kysely, disposes once without replacement', async () => {
  const target = await createFixtureDatabase();
  const admin = createDb(target.url);
  try {
    let settingsCreated = 0;
    let settingsClient: ControlledPgClient | undefined;
    let settingsBodyCalled = false;
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            queryTimeoutMs: 100,
            createClient: (config) => {
              settingsCreated += 1;
              const client = new ControlledPgClient(config, {
                stall: (text) => text.includes("from pg_settings where name = 'statement_timeout'"),
              });
              settingsClient = client;
              return client;
            },
          },
          async () => {
            settingsBodyCalled = true;
            return 'unexpected';
          },
        ),
      (error) => error instanceof SessionError && error.kind === 'owner_lost',
    );
    assert.equal(settingsBodyCalled, false);
    assert.equal(settingsCreated, 1);
    assert.equal(settingsClient?.endCalls, 1);
    assert.equal(
      settingsClient?.queries.some((text) => text.includes('pg_try_advisory_lock')),
      false,
    );

    const beforeEvents: string[] = [];
    let beforeCreated = 0;
    let beforeClient: ControlledPgClient | undefined;
    let beforeBodyCalled = false;
    const beforeStarted = Date.now();
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            coldStartRetry: true,
            queryTimeoutMs: 120,
            onEvent: (event) => beforeEvents.push(event.kind),
            createClient: (config) => {
              beforeCreated += 1;
              const client = new ControlledPgClient(config, {
                stall: (text) =>
                  text.includes('pg_try_advisory_lock') && !text.includes('pg_advisory_unlock'),
              });
              beforeClient = client;
              return client;
            },
          },
          async () => {
            beforeBodyCalled = true;
            return 'unexpected';
          },
        ),
      (error) => error instanceof SessionError && error.kind === 'owner_lost',
    );
    assert.ok(Date.now() - beforeStarted < 3_000);
    assert.equal(beforeBodyCalled, false);
    assert.equal(beforeCreated, 1);
    assert.equal(beforeClient?.endCalls, 1);
    assert.equal(
      beforeClient?.queries.some((text) => text.includes('pg_advisory_unlock')),
      false,
    );
    assert.deepEqual(beforeEvents, ['connecting', 'checking_ledger']);
    const beforePid = (beforeClient!.inner as unknown as { processID?: number }).processID;
    assert.ok(typeof beforePid === 'number' && beforePid > 0);
    await waitForCount(
      async () => {
        const row = await sql<{ count: number }>`
          select count(*)::int as count from pg_stat_activity where pid = ${beforePid!}::int
        `.execute(admin);
        return Number(row.rows[0]?.count ?? 0);
      },
      0,
      'pre-lock stalled backend session should be disposed',
    );

    let afterCreated = 0;
    let afterClient: ControlledPgClient | undefined;
    let abortObserved = false;
    let postLossQueries = 0;
    let postLossError: unknown = null;
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            coldStartRetry: true,
            queryTimeoutMs: 120,
            createClient: (config) => {
              afterCreated += 1;
              const client = new ControlledPgClient(config, {
                stall: (text) => text.includes('__foreground_stall__'),
              });
              afterClient = client;
              return client;
            },
          },
          async (session) => {
            session.signal.addEventListener('abort', () => {
              abortObserved = true;
            }, { once: true });
            try {
              await sql`select '__foreground_stall__' as marker`.execute(session.db);
            } catch (error) {
              const beforeQueries = afterClient?.queries.length ?? 0;
              try {
                await sql`select 'after_loss' as marker`.execute(session.db);
              } catch (second) {
                postLossError = second;
              }
              postLossQueries = (afterClient?.queries.length ?? 0) - beforeQueries;
              throw error;
            }
            return 'unexpected';
          },
        ),
      (error) => error instanceof SessionError && error.kind === 'owner_lost',
    );
    assert.equal(abortObserved, true);
    assert.equal(afterCreated, 1);
    assert.equal(afterClient?.endCalls, 1);
    assert.equal(postLossQueries, 0);
    assert.ok(postLossError instanceof SessionError && postLossError.kind === 'owner_lost');
    assert.equal(
      afterClient?.queries.some((text) => text.includes('pg_advisory_unlock')),
      false,
    );
    assert.equal(
      afterClient?.queries.some((text) => text.includes('after_loss')),
      false,
    );
    const afterPid = (afterClient!.inner as unknown as { processID?: number }).processID;
    assert.ok(typeof afterPid === 'number' && afterPid > 0);
    await waitForCount(
      async () => {
        const row = await sql<{ count: number }>`
          select count(*)::int as count from pg_stat_activity where pid = ${afterPid!}::int
        `.execute(admin);
        return Number(row.rows[0]?.count ?? 0);
      },
      0,
      'post-ownership stalled backend session should be disposed',
    );

    const child = await runStalledChild(target.url);
    assert.equal(child.timedOut, false, `stalled child did not exit: ${child.stderr}`);
    assert.equal(child.exitCode, 0, child.stderr);
    const childPayload = JSON.parse(child.stdout) as { elapsedMs: number };
    assert.ok(childPayload.elapsedMs < 5_000);
  } finally {
    await closeDb(admin);
    await target.stop();
  }
});

test('writer session preserves commit uncertainty, known rejection and healthy cleanup after unlock failure', async () => {
  const target = await createFixtureDatabase();
  const admin = createDb(target.url);
  try {
    await sql`create table commit_probe (value text not null)`.execute(admin);

    let ackClient: ControlledPgClient | undefined;
    let ackCreated = 0;
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            queryTimeoutMs: 120,
            createClient: (config) => {
              ackCreated += 1;
              const client = new ControlledPgClient(config, {
                stall: (text) => text.trim().toLowerCase() === 'commit',
              });
              ackClient = client;
              return client;
            },
          },
          async (session) => {
            await session.transaction(async (trx) => {
              await sql`insert into commit_probe(value) values ('missing-ack')`.execute(trx);
              return 'value';
            });
            return 'unexpected';
          },
        ),
      (error) => error instanceof SessionError && error.kind === 'commit_unknown',
    );
    assert.equal(ackCreated, 1);
    assert.equal(ackClient?.endCalls, 1);
    assert.equal(
      ackClient?.queries.some((query) => query.trim().toLowerCase() === 'rollback'),
      false,
    );
    assert.equal(
      ackClient?.queries.some((query) => query.includes('pg_advisory_unlock')),
      false,
    );
    await waitForCount(
      async () => {
        const row = await sql<{ count: number }>`
          select count(*)::int as count from commit_probe where value = 'missing-ack'
        `.execute(admin);
        return Number(row.rows[0]?.count ?? 0);
      },
      0,
      'COMMIT intercepted before submission leaves no durable row',
    );

    // PostgreSQL commits, but the session receives a transport error instead of the result.
    const pipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            createClient: (config) =>
              new ControlledPgClient(config, { afterCommitError: pipe }),
          },
          (session) =>
            session.transaction(async (trx) => {
              await sql`insert into commit_probe(value) values ('committed-no-ack')`.execute(trx);
            }),
        ),
      (error) => error instanceof SessionError && error.kind === 'commit_unknown',
    );
    const durable = await sql<{ count: number }>`
      select count(*)::int as count from commit_probe where value = 'committed-no-ack'
    `.execute(admin);
    assert.equal(Number(durable.rows[0]?.count), 1);
    for (const code of ['40003', '57014']) {
      const response = Object.assign(new pg.DatabaseError('server error', 0, 'error'), { code });
      const checked = await runWithWriterSession(
        target.url,
        {
          requireSchema: false,
          verifyClock: false,
          createClient: (config) =>
            new ControlledPgClient(config, {
              reject: (text) => (text.trim().toLowerCase() === 'commit' ? response : null),
            }),
        },
        (session) =>
          assert.rejects(
            () => session.transaction(async () => 1),
            (error) => code === '57014'
              ? error === response
              : error instanceof SessionError && error.kind === 'commit_unknown',
          ),
      );
      assert.equal(checked.busy, false);
    }
    const rejection = Object.assign(new pg.DatabaseError('could not serialize access', 0, 'error'), {
      code: '40001',
    });
    let rejectClient: ControlledPgClient | undefined;
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: false,
            verifyClock: false,
            queryTimeoutMs: 120,
            createClient: (config) => {
              const client = new ControlledPgClient(config, {
                reject: (text) => (text.trim().toLowerCase() === 'commit' ? rejection : null),
              });
              rejectClient = client;
              return client;
            },
          },
          async (session) => {
            await session.transaction(async (trx) => {
              await sql`insert into commit_probe(value) values ('known-reject')`.execute(trx);
              return 'value';
            });
            return 'unexpected';
          },
        ),
      (error) =>
        !(error instanceof SessionError) &&
        (error as { code?: string }).code === '40001' &&
        error === rejection,
    );
    assert.equal(rejectClient?.endCalls, 1);
    assert.equal(
      rejectClient?.queries.filter((query) => query.trim().toLowerCase() === 'rollback').length,
      1,
    );
    assert.equal(
      rejectClient?.queries.filter((query) => query.includes('pg_advisory_unlock')).length,
      1,
    );
    await waitForCount(
      async () => {
        const row = await sql<{ count: number }>`
          select count(*)::int as count from commit_probe where value = 'known-reject'
        `.execute(admin);
        return Number(row.rows[0]?.count ?? 0);
      },
      0,
      'known rejected commit must roll back',
    );

    let healthyClient: ControlledPgClient | undefined;
    const healthyEvents: string[] = [];
    const confirmed = await runWithWriterSession(
      target.url,
      {
        requireSchema: false,
        verifyClock: false,
        queryTimeoutMs: 120,
        onEvent: (event) => healthyEvents.push(event.kind),
        createClient: (config) => {
          const client = new ControlledPgClient(config, {
            reject: (text) =>
              text.includes('select pg_advisory_unlock') ? new Error('simulated unlock failure') : null,
          });
          healthyClient = client;
          return client;
        },
      },
      async (session) =>
        session.transaction(async (trx) => {
          await sql`insert into commit_probe(value) values ('confirmed')`.execute(trx);
          return 'committed-value';
        }),
    );
    assert.equal(confirmed.busy, false);
    if (!confirmed.busy) assert.equal(confirmed.value, 'committed-value');
    assert.equal(healthyClient?.endCalls, 1);
    assert.equal(
      healthyClient?.queries.filter((query) => query.includes('pg_advisory_unlock')).length,
      1,
    );
    assert.deepEqual(healthyEvents, ['connecting', 'checking_ledger', 'finishing']);
    const confirmedRow = await sql<{ count: number }>`
      select count(*)::int as count from commit_probe where value = 'confirmed'
    `.execute(admin);
    assert.equal(Number(confirmedRow.rows[0]?.count ?? 0), 1);
  } finally {
    await closeDb(admin);
    await target.stop();
  }
});

test('foreground collect CLI separates stderr phases from stdout result and failed readiness prevents dispatch', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const parent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-foreground-cli-'));
  const evidenceRoot = path.join(parent, 'evidence');
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadMarketConfig('ru-moscow');
    const clock = new SimulationClock('2026-12-19T06:30:00.000Z');
    const provisionCtx: DailyContext = { profile: 'live', clock, config };
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) => provisionReviewedLedger(session, provisionCtx, { actor: 'test', reason: 'live provision' }),
    );
    assert.equal(opened.busy, false);
    const bound = await runWithWriterSession(
      target.url,
      { requireSchema: true, expectedProfile: 'live', verifyClock: false },
      async (session) => {
        const ctx: DailyContext = { profile: 'live', clock, config, evidenceDir: evidenceRoot };
        return initializeLiveEvidenceRoot(session, ctx, { actor: 'test', reason: 'bind live evidence' });
      },
    );
    assert.equal(bound.busy, false);

    const cli = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/daily.ts', 'collect', '--live'], {
        cwd: path.resolve('.'),
        env: {
          PATH: process.env.PATH ?? '',
          ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
          ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
          DATABASE_URL: target.url,
          GPU_LEDGER_EVIDENCE_DIR: evidenceRoot,
          GPU_LEDGER_HOST_LOCK_PORT: '0',
        },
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
    assert.equal(cli.exitCode, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout) as {
      command: string;
      status: string;
      results: unknown[];
    };
    assert.equal(parsed.command, 'collect');
    assert.equal(parsed.status, 'ok');
    assert.deepEqual(parsed.results, []);
    assert.doesNotMatch(cli.stdout, /Connecting to PostgreSQL|Checking ledger|Finishing/);
    assert.deepEqual(
      cli.stderr.trim().split('\n'),
      [
        'Connecting to PostgreSQL...',
        'Checking ledger and writer ownership...',
        'Finishing...',
      ],
    );

    const enrolled = await runWithWriterSession(
      target.url,
      { requireSchema: true, expectedProfile: 'live', verifyClock: false },
      (session) =>
        enrollSources(session, provisionCtx, {
          start: '2099-01-01',
          endBefore: null,
          opensLocal: '09:00',
          actor: 'test',
          reason: 'enroll for readiness check',
        }),
    );
    assert.equal(enrolled.busy, false);

    const acquisition = new ScriptedAcquisition(() => {
      throw new Error('shop dispatch must not occur on failed readiness');
    });
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          { requireSchema: true, expectedProfile: 'live', verifyClock: false },
          async (session) => {
            const ctx: DailyContext = {
              profile: 'live',
              clock: new SimulationClock('2099-01-01T06:30:00.000Z'),
              config,
            };
            return collectDailyCurrentDay(session, ctx, { acquisition });
          },
        ),
      (error) => error instanceof DailyError && error.code === 'EVIDENCE_DIR_REQUIRED',
    );
    assert.equal(acquisition.calls.length, 0);

    let driftBodyRan = false;
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          {
            requireSchema: true,
            expectedProfile: 'live',
            expectedProvisionDigest: '0'.repeat(64),
            verifyClock: false,
          },
          async () => {
            driftBodyRan = true;
            return 'unexpected';
          },
        ),
      /CONFIG_DRIFT/,
    );
    assert.equal(driftBodyRan, false);
  } finally {
    await closeDb(db);
    await target.stop();
    await rm(parent, { recursive: true, force: true });
  }
});

test('intentional origin pacing waits are reported before they occur', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T05:00:00.000Z' });
  try {
    await scenario.enroll('2031-03-01');
    scenario.setClock('2031-03-01T06:10:00.000Z');
    const waits: Array<{ durationMs: number; resumeAt: Date; reason: string }> = [];
    const collected: string[] = [];
    let resumes = 0;
    const ctx: DailyContext = {
      ...scenario.ctx,
      onCollecting: (sourceKey) => {
        if (resumes < waits.length) {
          assert.equal(scenario.clock.waits.length, waits.length);
          assert.equal(sourceKey, collected.at(-1));
          resumes += 1;
        } else {
          collected.push(sourceKey);
        }
      },
      onWait: (notice) => {
        assert.equal(resumes, waits.length);
        assert.equal(scenario.clock.waits.length, waits.length);
        waits.push(notice);
      },
    };
    const result = await scenario.runSim((session) =>
      collectDailyCurrentDay(session, ctx, { acquisition: makeFixtureAcquisition() }),
    );
    assert.equal(result.results.length, 2);
    assert.deepEqual(collected, result.results.map((row) => row.sourceKey));
    assert.ok(waits.length > 0);
    assert.equal(resumes, waits.length);
    assert.equal(waits.length, scenario.clock.waits.length);
    for (const [index, notice] of waits.entries()) {
      assert.equal(notice.reason, 'origin_pacing');
      assert.equal(notice.durationMs, scenario.clock.waits[index]);
      assert.ok(notice.durationMs > 0);
      assert.ok(notice.resumeAt instanceof Date);
      assert.ok(Number.isFinite(notice.resumeAt.getTime()));
    }
  } finally {
    await scenario.cleanup();
  }
});
