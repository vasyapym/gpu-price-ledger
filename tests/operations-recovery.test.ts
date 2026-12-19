import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { DailyError } from '../src/domain/errors.ts';
import { disableSourceStandalone } from '../src/domain/daily-ledger.ts';
import { attemptNeedsAttention, collectExitCode } from '../src/domain/daily-collect.ts';
import { buildManifest } from '../src/domain/reviewed-config.ts';
import {
  connectWriterClient,
  isTransientConnectFailure,
  runWithWriterSession,
  SessionError,
  type ConnectablePgClient,
} from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import {
  assertBackupRoots,
  assertIdentitySequenceSafety,
  assertPrivateExistingDirectory,
  assertRestoreTargetsDistinct,
  classifyCheckpointOutcome,
  copyEvidenceInventory,
  inspectEvidenceInventory,
  prepareCheckpoint,
  summarizeEvidenceInventory,
  verifyCheckpoint,
  type IdentitySequenceRow,
} from '../scripts/lib/logical-backup.ts';
import {
  buildPgEnvironment,
  connectionToUrl,
  escapePgPassField,
  formatPgPassLine,
  parseOperationalConnection,
  RecoveryError,
  withTemporaryPgPass,
} from '../scripts/lib/pg-tools.ts';
import {
  captureSemanticSnapshot,
  calendarSummary,
  compareSemanticSnapshots,
  copyEvidenceRoot,
  createRecoveryScenario,
  createSimulationServices,
  RECOVERY_DATES,
  RECOVERY_EVALUATED_AT,
  RECOVERY_INTERVAL,
} from './helpers/recovery.ts';
import { createSimulationScenario } from './helpers/scenario.ts';
import { fixturePageBytes } from './helpers/scenario.ts';
import { responseBytes, SimulationClock } from '../src/domain/daily-simulation.ts';
import { loadReviewedConfigSnapshot } from '../scripts/lib/logical-backup.ts';

function runRehearsalCli(args: string[]): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/restore-rehearsal.ts', ...args], {
      cwd: path.resolve('.'),
      env: { PATH: process.env.PATH ?? '', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) },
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

async function insertStaleRunningAttempt(
  db: ReturnType<typeof createDb>,
  config: Awaited<ReturnType<typeof loadReviewedConfigSnapshot>>['config'],
): Promise<{ runId: string; origin: string }> {
  const enrollment = await sql<{
    enrollment_id: string;
    scope_id: string;
    policy_id: string;
  }>`
    select e.id::text as enrollment_id, e.scope_id::text as scope_id, e.policy_id::text as policy_id
    from daily_enrollment e
    join scope sc on sc.id = e.scope_id
    join source src on src.id = sc.source_id
    where src.key = 'regard' and e.starts_on = '2031-03-01'::date
    limit 1
  `.execute(db);
  const row = enrollment.rows[0];
  assert.ok(row);
  const boundary = config.boundary('regard');
  const opensAt = new Date('2031-03-01T06:00:00.000Z');
  const closesAt = new Date('2031-03-01T21:00:00.000Z');
  const slotKey = new Date('2031-02-28T21:00:00.000Z');
  const manifest = buildManifest(
    boundary.boundary,
    boundary.boundaryDigest,
    { opensAt, closesAt, timezone: 'Europe/Moscow' },
    null,
  );
  const inserted = await sql<{ id: string }>`
    insert into run(
      scope_id, scheduled_for, attempt, policy_id, status, started_at, finished_at,
      manifest, stats, acquisition_origin, enrollment_id, local_date,
      acquisition_completed_at, reason_code, retryable
    ) values (
      ${row.scope_id}::bigint, ${slotKey.toISOString()}::timestamptz, 1, ${row.policy_id}::bigint,
      'running', ${'2031-03-01T06:10:00.000Z'}::timestamptz, null,
      ${JSON.stringify(manifest)}::jsonb, '{}'::jsonb, 'simulation', ${row.enrollment_id}::bigint,
      '2031-03-01'::date, null, null, false
    ) returning id::text
  `.execute(db);
  const runId = inserted.rows[0]!.id;
  const request = boundary.boundary.expectedRequests[0]!;
  await sql`
    insert into dispatch_event(
      run_id, request_key, ordinal, reservation_id, phase, origin, event_at,
      outcome, reason_code, http_status, byte_count, elapsed_ms, retry_after_at,
      body_hash, capture_id, detail
    ) values (
      ${runId}::bigint, ${request.key}, 1, null, 'reserved', ${request.origin},
      ${'2031-03-01T06:10:00.000Z'}::timestamptz, null, null, null, null, null, null,
      null, null, '{}'::jsonb
    )
  `.execute(db);
  return { runId, origin: request.origin };
}

test('checkpoint preparation reconciles stale attempts once, reports new origin stops, and BUSY changes nothing', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T06:10:00.000Z' });
  try {
    await scenario.enroll('2031-03-01');
    const stale = await insertStaleRunningAttempt(scenario.db, scenario.config);
    scenario.setClock('2031-03-01T06:30:00.000Z');

    const prepared = await scenario.runSim((session) => prepareCheckpoint(session, scenario.ctx));
    assert.equal(prepared.reconciledAttempts, 1);
    assert.equal(prepared.newOriginStops, 1);
    assert.equal(prepared.recovered[0]?.runId, stale.runId);
    assert.equal(prepared.recovered[0]?.reasonCode, 'INTERRUPTED');
    assert.deepEqual(prepared.recovered[0]?.blockedOrigins, [stale.origin]);

    const runRow = await sql<{ status: string; reason_code: string; retryable: boolean }>`
      select status, reason_code, retryable from run where id = ${stale.runId}::bigint
    `.execute(scenario.db);
    assert.deepEqual(runRow.rows[0], { status: 'failed', reason_code: 'INTERRUPTED', retryable: false });
    const outcomes = await sql<{ outcome: string; reason_code: string }>`
      select outcome, reason_code from dispatch_event
      where run_id = ${stale.runId}::bigint and phase = 'outcome'
    `.execute(scenario.db);
    assert.deepEqual(outcomes.rows, [{ outcome: 'unknown', reason_code: 'INTERRUPTED' }]);
    const safety = await sql<{ blocked_at: Date | null; block_reason: string | null }>`
      select blocked_at, block_reason from origin_safety where origin = ${stale.origin}
    `.execute(scenario.db);
    assert.ok(safety.rows[0]?.blocked_at);
    assert.equal(safety.rows[0]?.block_reason, 'UNKNOWN_DISPATCH');
    const decision = await sql<{ count: string }>`
      select count(*)::text as count from ledger_decision where action = 'origin_block' and reason = 'UNKNOWN_DISPATCH'
    `.execute(scenario.db);
    assert.equal(decision.rows[0]?.count, '1');

    const second = await scenario.runSim((session) => prepareCheckpoint(session, scenario.ctx));
    assert.equal(second.reconciledAttempts, 0);
    assert.equal(second.newOriginStops, 0);
    const running = await sql<{ count: string }>`
      select count(*)::text as count from run where acquisition_origin = 'simulation' and status = 'running'
    `.execute(scenario.db);
    assert.equal(running.rows[0]?.count, '0');
    const safetyStill = await sql<{ block_reason: string | null }>`
      select block_reason from origin_safety where origin = ${stale.origin}
    `.execute(scenario.db);
    assert.equal(safetyStill.rows[0]?.block_reason, 'UNKNOWN_DISPATCH');

    // BUSY writer contention returns without changing attempts/decisions.
    const before = await sql<{
      runs: string;
      decisions: string;
    }>`select
      (select count(*)::text from run) as runs,
      (select count(*)::text from ledger_decision) as decisions
    `.execute(scenario.db);
    const held = await runWithWriterSession(
      scenario.target.url,
      { requireSchema: true, verifyClock: false },
      async () => {
        const busy = await runWithWriterSession(
          scenario.target.url,
          { requireSchema: true, verifyClock: false },
          async () => 'never',
        );
        assert.equal(busy.busy, true);
        return 'held';
      },
    );
    assert.equal(held.busy, false);
    const after = await sql<{
      runs: string;
      decisions: string;
    }>`select
      (select count(*)::text from run) as runs,
      (select count(*)::text from ledger_decision) as decisions
    `.execute(scenario.db);
    assert.deepEqual(after.rows[0], before.rows[0]);
  } finally {
    await scenario.cleanup();
  }
});

test('exported snapshot is consistent across independent disable for both cut readers and fresh read sees disable', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T06:10:00.000Z' });
  try {
    await scenario.enroll('2031-03-01');
    scenario.setClock('2031-03-01T06:30:00.000Z');
    const result = await scenario.runSim(
      async (session) => {
        return session.transaction(
          async (trx) => {
            const snapshot = (
              await sql<{ snapshot_id: string }>`select pg_export_snapshot() as snapshot_id`.execute(trx)
            ).rows[0]!.snapshot_id;
            const before = await sql<{ enabled: boolean; decisions: string }>`
              select (select enabled from source where key = 'regard') as enabled,
                     (select count(*)::text from ledger_decision where action = 'disable') as decisions
            `.execute(trx);
            const disabled = await disableSourceStandalone(scenario.target.url, {
              sourceKey: 'regard',
              actor: 'operator',
              reason: 'independent emergency disable during checkpoint snapshot',
              decidedAt: await scenario.clock.wall(),
            });
            assert.equal(disabled.changed, true);
            const exporterAfter = await sql<{ enabled: boolean; decisions: string }>`
              select (select enabled from source where key = 'regard') as enabled,
                     (select count(*)::text from ledger_decision where action = 'disable') as decisions
            `.execute(trx);

            const importer = new pg.Client({ connectionString: scenario.target.url });
            importer.on('error', () => {});
            await importer.connect();
            let importerState: { enabled: boolean; decisions: string };
            try {
              await importer.query('begin isolation level repeatable read read only');
              const quoted = snapshot.replace(/'/g, "''");
              await importer.query(`set transaction snapshot '${quoted}'`);
              const imported = await importer.query<{ enabled: boolean; decisions: string }>(
                `select (select enabled from source where key = 'regard') as enabled,
                        (select count(*)::text from ledger_decision where action = 'disable') as decisions`,
              );
              importerState = imported.rows[0]!;
              await importer.query('commit');
            } finally {
              await importer.end().catch(() => {});
            }
            return {
              before: before.rows[0]!,
              exporterAfter: exporterAfter.rows[0]!,
              importerState,
            };
          },
          { isolationLevel: 'repeatable read', readOnly: true },
        );
      },
    );
    assert.deepEqual(result.before, { enabled: true, decisions: '0' });
    assert.deepEqual(result.exporterAfter, { enabled: true, decisions: '0' });
    assert.deepEqual(result.importerState, { enabled: true, decisions: '0' });
    const fresh = await sql<{ enabled: boolean; decisions: string }>`
      select (select enabled from source where key = 'regard') as enabled,
             (select count(*)::text from ledger_decision where action = 'disable') as decisions
    `.execute(scenario.db);
    assert.deepEqual(fresh.rows[0], { enabled: false, decisions: '1' });
  } finally {
    await scenario.cleanup();
  }
});

test('pg-tools: connection parsing, pgpass escaping/cleanup, TLS refusal, env whitelist and outcome mapping', async () => {
  const parsed = parseOperationalConnection(
    'postgres://us%3Aer:pa%3Ass%5Cword@127.0.0.1:5432/ledger',
  );
  assert.equal(parsed.user, 'us:er');
  assert.equal(parsed.password, 'pa:ss\\word');
  assert.equal(parsed.database, 'ledger');
  assert.equal(parsed.port, 5432);
  assert.equal(parsed.sslmode, 'disable');
  assert.equal(escapePgPassField('a:b\\c'), 'a\\:b\\\\c');
  assert.equal(
    formatPgPassLine(parsed),
    '127.0.0.1:5432:ledger:us\\:er:pa\\:ss\\\\word\n',
  );
  const roundTrip = parseOperationalConnection(connectionToUrl(parsed));
  assert.deepEqual(roundTrip, parsed);

  assert.throws(
    () => parseOperationalConnection('postgres://ep-test-pooler.us-east-2.aws.neon.tech:5432/ledger?sslmode=verify-full'),
    (error: unknown) => error instanceof RecoveryError && error.code === 'WRITER_SESSION_REQUIRED',
  );
  const expectCode = (fn: () => unknown, code: string): void => {
    assert.throws(fn, (error: unknown) => error instanceof RecoveryError && error.code === code);
  };
  expectCode(() => parseOperationalConnection('postgres://u:p@127.0.0.1/db?host=evil'), 'UNSUPPORTED_CONNECTION_OPTION');
  expectCode(
    () => parseOperationalConnection('postgres://u:p@127.0.0.1/db?sslmode=disable&sslmode=disable'),
    'DUPLICATE_CONNECTION_OPTION',
  );
  expectCode(() => parseOperationalConnection('postgres://u:p@db.example:5432/ledger'), 'TLS_REQUIRED');
  expectCode(
    () => parseOperationalConnection('postgres://u:p@db.example:5432/ledger?sslmode=require'),
    'UNSUPPORTED_TLS_MODE',
  );
  expectCode(
    () => parseOperationalConnection('postgres://u:p@db.example:5432/ledger?sslmode=disable'),
    'TLS_REQUIRED',
  );
  const remote = parseOperationalConnection(
    'postgres://u:p@db.example:5432/ledger?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fca.pem',
  );
  assert.equal(remote.sslmode, 'verify-full');
  assert.equal(remote.sslrootcert, '/etc/ssl/ca.pem');

  const previous = {
    PGSSLMODE: process.env.PGSSLMODE,
    PGSERVICE: process.env.PGSERVICE,
    PGHOSTADDR: process.env.PGHOSTADDR,
    PGPASSWORD: process.env.PGPASSWORD,
  };
  process.env.PGSSLMODE = 'disable';
  process.env.PGSERVICE = 'ambient-service';
  process.env.PGHOSTADDR = '10.0.0.1';
  process.env.PGPASSWORD = 'ambient-secret';
  try {
    const passPath = '/private/tmp/pgpass-test';
    const env = buildPgEnvironment(remote, passPath, { includePath: true });
    assert.equal(env['PGHOST'], 'db.example');
    assert.equal(env['PGPASSFILE'], passPath);
    assert.equal(env['PGSSLMODE'], 'verify-full');
    assert.equal(env['PGSSLROOTCERT'], '/etc/ssl/ca.pem');
    assert.equal(env['PGCONNECT_TIMEOUT'], '10');
    assert.equal(Object.hasOwn(env, 'PGSERVICE'), false);
    assert.equal(Object.hasOwn(env, 'PGHOSTADDR'), false);
    assert.equal(Object.hasOwn(env, 'PGPASSWORD'), false);
    assert.equal(Object.keys(env).every((key) => key === 'PATH' || key.startsWith('PG')), true);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  let seenDir = '';
  let seenFile = '';
  await assert.rejects(
    () =>
      withTemporaryPgPass(parsed, async (passfilePath) => {
        seenFile = passfilePath;
        seenDir = path.dirname(passfilePath);
        const fileInfo = await lstat(passfilePath);
        const dirInfo = await lstat(seenDir);
        assert.equal(fileInfo.mode & 0o777, 0o600);
        assert.equal(dirInfo.mode & 0o777, 0o700);
        assert.equal(await readFile(passfilePath, 'utf8'), formatPgPassLine(parsed));
        throw new Error('simulated failure');
      }),
    /simulated failure/,
  );
  await assert.rejects(() => lstat(seenDir), /ENOENT/);
  await withTemporaryPgPass(parsed, async (passfilePath) => {
    seenFile = passfilePath;
    assert.equal(await readFile(passfilePath, 'utf8'), formatPgPassLine(parsed));
  });
  await assert.rejects(() => lstat(path.dirname(seenFile)), /ENOENT/);

  const policyLimited = classifyCheckpointOutcome({
    permittedEvidenceComplete: true,
    evidenceState: 'policy_limited',
    reconciledAttempts: 0,
    newOriginStops: 0,
  });
  assert.deepEqual(policyLimited, { status: 'completed', code: 'POLICY_LIMITED', exitCode: 0 });
  const partial = classifyCheckpointOutcome({
    permittedEvidenceComplete: false,
    evidenceState: 'partial',
    reconciledAttempts: 0,
    newOriginStops: 0,
  });
  assert.deepEqual(partial, { status: 'attention', code: 'EVIDENCE_PARTIAL', exitCode: 2 });
  const reconciled = classifyCheckpointOutcome({
    permittedEvidenceComplete: true,
    evidenceState: 'complete',
    reconciledAttempts: 1,
    newOriginStops: 1,
  });
  assert.deepEqual(reconciled, { status: 'attention', code: 'ATTEMPTS_RECONCILED', exitCode: 2 });
});

test('evidence inventory and copy honor mixed expiry, exact deadlines, retain_until ceilings, missing/corrupt, orphan and diagnostic fingerprint rules', async () => {
  const { scenario } = await createRecoveryScenario();
  const workDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-inventory-test-'));
  try {
    // Failed run retaining one diagnostic-only capture body with a unique hash.
    scenario.setClock('2031-03-07T06:10:00.000Z');
    const failedDay = await scenario.collect(async (input) => {
      if (input.request.productId === '795365') {
        const bytes = await fixturePageBytes(input.request.productId);
        return responseBytes(
          input,
          Buffer.concat([Buffer.from(bytes), Buffer.from('\n<!-- failed diagnostic body variant -->\n')]),
        );
      }
      if (input.request.productId === '493607') {
        return { kind: 'transport_error', code: 'DNS', bytesRead: null };
      }
      return responseBytes(input, await fixturePageBytes(input.request.productId));
    });
    const failedRegard = failedDay.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(failedRegard.status, 'failed');
    assert.equal(failedRegard.reasonCode, 'DNS');
    const failedRun = await sql<{ id: string; captures: string }>`
      select r.id::text as id,
        (select count(*)::text from capture c where c.run_id = r.id) as captures
      from run r
      join scope sc on sc.id = r.scope_id join source src on src.id = sc.source_id
      where src.key = 'regard' and r.status = 'failed'
      order by r.id desc limit 1
    `.execute(scenario.db);
    assert.equal(failedRun.rows[0]?.captures, '1');

    const copyRoot = path.join(workDir, 'root-a');
    await copyEvidenceRoot(scenario.evidenceDir, copyRoot);
    const orphanName = `${'c'.repeat(64)}.bin`;
    await writeFile(path.join(copyRoot, orphanName), 'orphan-body', { mode: 0o600 });
    const baselineTime = new Date('2031-03-08T00:00:00.000Z');
    const baseline = await inspectEvidenceInventory(scenario.db, scenario.ctx, baselineTime, copyRoot);
    assert.equal(baseline.entries.length, 8);
    assert.ok(baseline.entries.every((entry) => entry.status === 'backed_up'));
    assert.equal(baseline.counts.unreferencedPhysicalFileCount, 1);
    assert.equal(baseline.counts.bodylessOutcomeCount > 0, true);
    assert.equal(baseline.counts.rawHashCaptureCount, baseline.counts.captureReferenceCount);

    const destA = path.join(workDir, 'dest-a');
    const copiedBaseline = await copyEvidenceInventory(baseline, copyRoot, destA);
    assert.equal(copiedBaseline.filter((entry) => entry.status === 'backed_up').length, 8);
    assert.equal(copiedBaseline.every((entry) => entry.status !== 'backed_up' || entry.archivedBytes === entry.sizeBytes), true);
    assert.equal((await readdir(destA)).length, 8);
    await assert.rejects(() => lstat(path.join(destA, orphanName)), /ENOENT/);

    // Mixed grants at a later evaluation time: D0/D1 refs expired while D3 refs remain permitted.
    const laterTime = new Date('2031-04-02T12:00:00.000Z');
    const later = await inspectEvidenceInventory(scenario.db, scenario.ctx, laterTime, copyRoot);
    const mixed = later.entries.find(
      (entry) =>
        entry.status === 'backed_up' &&
        entry.refs.some((ref) => ref.permission === 'permitted') &&
        entry.refs.some((ref) => ref.permission === 'expired'),
    );
    assert.ok(mixed, 'expected a hash with one expired and one still-permitted reference');
    assert.equal(
      later.entries.filter((entry) => entry.status === 'backed_up').length,
      6,
    );
    assert.equal(later.entries.filter((entry) => entry.status === 'expired').length, 2);
    for (const ref of mixed.refs) {
      assert.ok(ref.permittedUntil);
      if (ref.permission === 'expired') assert.ok(laterTime.getTime() >= Date.parse(ref.permittedUntil!));
    }
    const destLater = path.join(workDir, 'dest-later');
    const copiedLater = await copyEvidenceInventory(later, copyRoot, destLater);
    assert.equal(copiedLater.filter((entry) => entry.status === 'backed_up').length, 6);
    assert.equal(copiedLater.filter((entry) => entry.status === 'expired').length, 2);
    assert.equal((await readdir(destLater)).length, 6);

    const expiredSingle = later.entries.find(
      (entry) =>
        entry.status === 'expired' &&
        entry.refs.length > 0 &&
        entry.refs.every((ref) => ref.permittedUntil === entry.refs[0]!.permittedUntil),
    );
    assert.ok(expiredSingle);
    const deadline = new Date(expiredSingle.refs[0]!.permittedUntil!);
    const atDeadline = await inspectEvidenceInventory(scenario.db, scenario.ctx, deadline, copyRoot);
    assert.equal(atDeadline.entries.find((entry) => entry.sha256 === expiredSingle.sha256)?.status, 'expired');
    const justBefore = await inspectEvidenceInventory(
      scenario.db,
      scenario.ctx,
      new Date(deadline.getTime() - 1),
      copyRoot,
    );
    assert.equal(justBefore.entries.find((entry) => entry.sha256 === expiredSingle.sha256)?.status, 'backed_up');

    // blob.retain_until is an earlier ceiling, never an extension.
    const ceilingHash = mixed.sha256;
    const ceiling = new Date('2031-03-10T00:00:00.000Z');
    await sql`update blob set retain_until = ${ceiling.toISOString()}::timestamptz where sha256 = ${ceilingHash}`.execute(scenario.db);
    try {
      const atCeiling = await inspectEvidenceInventory(scenario.db, scenario.ctx, ceiling, copyRoot);
      const ceilingEntry = atCeiling.entries.find((entry) => entry.sha256 === ceilingHash)!;
      assert.equal(ceilingEntry.status, 'expired');
      assert.equal(ceilingEntry.refs.every((ref) => ref.permission === 'expired'), true);
      assert.equal(ceilingEntry.refs.every((ref) => ref.reason === 'BLOB_RETAIN_UNTIL_REACHED'), true);
      const beforeCeiling = await inspectEvidenceInventory(
        scenario.db,
        scenario.ctx,
        new Date(ceiling.getTime() - 1),
        copyRoot,
      );
      const beforeEntry = beforeCeiling.entries.find((entry) => entry.sha256 === ceilingHash)!;
      assert.equal(beforeEntry.status, 'backed_up');
      assert.equal(beforeEntry.refs.every((ref) => ref.permittedUntil === ceiling.toISOString()), true);
    } finally {
      await sql`update blob set retain_until = null where sha256 = ${ceilingHash}`.execute(scenario.db);
    }

    // Diagnostic fingerprint (no retained capture) is an explicit exclusion, not missing required evidence.
    const fingerprintHash = 'd'.repeat(64);
    await sql`
      insert into blob(sha256, storage_key, size_bytes, created_at, retain_until)
      values (${fingerprintHash}, ${`${fingerprintHash}.bin`}, 5, now(), null)
    `.execute(scenario.db);
    const fakeEnrollment = await sql<{ enrollment_id: string; scope_id: string; policy_id: string }>`
      select e.id::text as enrollment_id, e.scope_id::text as scope_id, e.policy_id::text as policy_id
      from daily_enrollment e join scope sc on sc.id = e.scope_id join source src on src.id = sc.source_id
      where src.key = 'regard' limit 1
    `.execute(scenario.db);
    const enrollmentRow = fakeEnrollment.rows[0]!;
    const boundary = scenario.config.boundary('regard');
    const manifest = buildManifest(
      boundary.boundary,
      boundary.boundaryDigest,
      {
        opensAt: new Date('2031-03-08T06:00:00.000Z'),
        closesAt: new Date('2031-03-08T21:00:00.000Z'),
        timezone: 'Europe/Moscow',
      },
      null,
    );
    const diagRun = await sql<{ id: string }>`
      insert into run(scope_id, scheduled_for, attempt, policy_id, status, started_at, finished_at,
        manifest, stats, acquisition_origin, enrollment_id, local_date, acquisition_completed_at, reason_code, retryable)
      values (${enrollmentRow.scope_id}::bigint, '2031-03-07T21:00:00.000Z', 1, ${enrollmentRow.policy_id}::bigint,
        'running', '2031-03-08T06:10:00.000Z', null, ${JSON.stringify(manifest)}::jsonb, '{}'::jsonb,
        'simulation', ${enrollmentRow.enrollment_id}::bigint, '2031-03-08'::date, null, null, false)
      returning id::text
    `.execute(scenario.db);
    const diagRunId = diagRun.rows[0]!.id;
    const diagRequest = boundary.boundary.expectedRequests[0]!;
    const reservation = await sql<{ id: string }>`
      insert into dispatch_event(run_id, request_key, ordinal, reservation_id, phase, origin, event_at,
        outcome, reason_code, http_status, byte_count, elapsed_ms, retry_after_at, body_hash, capture_id, detail)
      values (${diagRunId}::bigint, ${diagRequest.key}, 1, null, 'reserved', ${diagRequest.origin},
        '2031-03-08T06:10:00.000Z', null, null, null, null, null, null, null, null, '{}'::jsonb)
      returning id::text
    `.execute(scenario.db);
    await sql`
      insert into dispatch_event(run_id, request_key, ordinal, reservation_id, phase, origin, event_at,
        outcome, reason_code, http_status, byte_count, elapsed_ms, retry_after_at, body_hash, capture_id, detail)
      values (${diagRunId}::bigint, ${diagRequest.key}, 1, ${reservation.rows[0]!.id}::bigint, 'outcome',
        ${diagRequest.origin}, '2031-03-08T06:10:01.000Z', 'http_error', 'HTTP_500', 500, 5, 10, null,
        ${fingerprintHash}, null, '{}'::jsonb)
    `.execute(scenario.db);
    const withDiagnostic = await inspectEvidenceInventory(scenario.db, scenario.ctx, baselineTime, copyRoot);
    const fingerprintEntry = withDiagnostic.entries.find((entry) => entry.sha256 === fingerprintHash)!;
    assert.equal(fingerprintEntry.status, 'excluded');
    assert.equal(fingerprintEntry.reason, 'DISPATCH_FINGERPRINT_NOT_RETAINED');
    assert.equal(fingerprintEntry.refs.some((ref) => ref.classification === 'diagnostic_fingerprint'), true);
    assert.equal(withDiagnostic.counts.diagnosticFingerprints >= 1, true);
    assert.equal(withDiagnostic.counts.requiredRetainedReferences, baseline.counts.requiredRetainedReferences);
    const diagnosticSummary = summarizeEvidenceInventory(withDiagnostic);
    assert.equal(diagnosticSummary.permittedEvidenceComplete, true);
    assert.equal(diagnosticSummary.evidenceState, 'policy_limited');

    // Missing/corrupt/invalid storage key and unreferenced DB blob.
    const rootB = path.join(workDir, 'root-b');
    await copyEvidenceRoot(scenario.evidenceDir, rootB);
    const entriesForProblems = baseline.entries.filter((entry) => entry.status === 'backed_up');
    const [missingEntry, corruptEntry, invalidKeyEntry] = entriesForProblems;
    assert.ok(missingEntry && corruptEntry && invalidKeyEntry);
    await rm(path.join(rootB, `${missingEntry.sha256}.bin`));
    const corruptBytes = await readFile(path.join(rootB, `${corruptEntry.sha256}.bin`));
    const tampered = Buffer.from(corruptBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    await writeFile(path.join(rootB, `${corruptEntry.sha256}.bin`), tampered, { mode: 0o600 });
    await sql`update blob set storage_key = 'invalid-key' where sha256 = ${invalidKeyEntry.sha256}`.execute(scenario.db);
    const unreferencedHash = 'e'.repeat(64);
    await sql`
      insert into blob(sha256, storage_key, size_bytes, created_at, retain_until)
      values (${unreferencedHash}, ${`${unreferencedHash}.bin`}, 3, now(), null)
    `.execute(scenario.db);
    const broken = await inspectEvidenceInventory(scenario.db, scenario.ctx, baselineTime, rootB);
    assert.equal(broken.entries.find((entry) => entry.sha256 === missingEntry.sha256)?.status, 'missing');
    assert.equal(broken.entries.find((entry) => entry.sha256 === missingEntry.sha256)?.reason, 'BODY_FILE_MISSING');
    assert.equal(broken.entries.find((entry) => entry.sha256 === corruptEntry.sha256)?.status, 'corrupt');
    assert.equal(broken.entries.find((entry) => entry.sha256 === corruptEntry.sha256)?.reason, 'BODY_HASH_MISMATCH');
    assert.equal(broken.entries.find((entry) => entry.sha256 === invalidKeyEntry.sha256)?.status, 'corrupt');
    assert.equal(broken.entries.find((entry) => entry.sha256 === invalidKeyEntry.sha256)?.reason, 'INVALID_STORAGE_KEY');
    assert.equal(broken.counts.unreferencedBlobCount >= 1, true);
    const brokenSummary = summarizeEvidenceInventory(broken);
    assert.equal(brokenSummary.permittedEvidenceComplete, false);
    assert.equal(brokenSummary.evidenceState, 'partial');
    const brokenOutcome = classifyCheckpointOutcome({
      permittedEvidenceComplete: brokenSummary.permittedEvidenceComplete,
      evidenceState: brokenSummary.evidenceState,
      reconciledAttempts: 0,
      newOriginStops: 0,
    });
    assert.equal(brokenOutcome.exitCode, 2);
    assert.equal(brokenOutcome.code, 'EVIDENCE_PARTIAL');

    // Private destination/overlap refusal boundaries.
    const looseDir = path.join(workDir, 'loose-dir');
    await mkdir(looseDir);
    await chmod(looseDir, 0o755);
    await assert.rejects(() => assertPrivateExistingDirectory(looseDir, 'BACKUP_DIR_INVALID'), /private directory/);
    const privateDir = path.join(workDir, 'private-dir');
    await mkdir(privateDir, { mode: 0o700 });
    await chmod(privateDir, 0o700);
    await assert.rejects(
      () => assertBackupRoots(path.resolve('.'), copyRoot, copyRoot),
      /distinct|evidence root/,
    );
    const nestedDir = path.join(copyRoot, 'nested');
    await mkdir(nestedDir, { mode: 0o700 });
    await chmod(nestedDir, 0o700);
    await assert.rejects(
      () => assertBackupRoots(path.resolve('.'), copyRoot, nestedDir),
      /distinct|backup directory/,
    );
  } finally {
    await scenario.cleanup();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('bounded cold-start connection retries: transient success/exhaustion, nonretryable single attempt, and exit classification', async () => {
  const created: Array<{ id: number; connect: number; end: number }> = [];
  let next = 0;
  const makeFactory = (outcomes: Array<Error | 'ok'>) => {
    return () => {
      const id = next++;
      const outcome = outcomes[id] ?? 'ok';
      const client: ConnectablePgClient = {
        async connect() {
          record.connect += 1;
          if (outcome !== 'ok') throw outcome;
        },
        on() {
          return undefined;
        },
        async end() {
          record.end += 1;
        },
      };
      const record = { id, connect: 0, end: 0 };
      created.push(record);
      return client;
    };
  };
  const transient = async (): Promise<{ client: ConnectablePgClient; attempts: number }> => {
    const waits: number[] = [];
    const result = await connectWriterClient('postgres://postgres:postgres@127.0.0.1:1/postgres', {
      attempts: 3,
      delaysMs: [1000, 3000],
      createClient: makeFactory([
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
        new Error('timeout expired'),
        'ok',
      ]),
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    assert.deepEqual(waits, [1000, 3000]);
    assert.equal(result.attempts, 3);
    return result;
  };
  const success = await transient();
  assert.equal(created.length, 3);
  assert.deepEqual(created.map((entry) => entry.connect), [1, 1, 1]);
  assert.deepEqual(created.map((entry) => entry.end), [1, 1, 0]);
  assert.equal(typeof success.client.connect, 'function');
  assert.equal(new Set(created.map((entry) => entry.id)).size, 3);

  created.length = 0;
  next = 0;
  const waits: number[] = [];
  await assert.rejects(
    () =>
      connectWriterClient('postgres://postgres:postgres@127.0.0.1:1/postgres', {
        attempts: 3,
        delaysMs: [1000, 3000],
        createClient: makeFactory([
          Object.assign(new Error('refused 1'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('refused 2'), { code: 'EAI_AGAIN' }),
          Object.assign(new Error('refused 3'), { code: '57P03' }),
        ]),
        wait: async (ms) => {
          waits.push(ms);
        },
      }),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { writerConnectAttempts?: number }).writerConnectAttempts === 3,
  );
  assert.deepEqual(waits, [1000, 3000]);
  assert.equal(created.length, 3);
  assert.deepEqual(created.map((entry) => entry.end), [1, 1, 1]);

  for (const code of ['28P01', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ENOTFOUND']) {
    created.length = 0;
    next = 0;
    const singleWaits: number[] = [];
    assert.equal(isTransientConnectFailure(Object.assign(new Error('no'), { code })), false);
    await assert.rejects(() =>
      connectWriterClient('postgres://postgres:postgres@127.0.0.1:1/postgres', {
        attempts: 3,
        delaysMs: [1000, 3000],
        createClient: makeFactory([Object.assign(new Error('no'), { code })]),
        wait: async (ms) => {
          singleWaits.push(ms);
        },
      }),
    );
    assert.equal(singleWaits.length, 0);
    assert.equal(created.length, 1);
    assert.equal(created[0]?.end, 1);
  }
  assert.equal(isTransientConnectFailure(new Error('timeout expired')), true);
  assert.equal(isTransientConnectFailure(Object.assign(new Error('x'), { code: '57P03' })), true);
  assert.equal(isTransientConnectFailure(Object.assign(new Error('x'), { code: '28P01' })), false);

  assert.equal(attemptNeedsAttention({ status: 'review_required' } as never), true);
  assert.equal(
    collectExitCode([
      { status: 'published' } as never,
      { status: 'review_required' } as never,
    ]),
    2,
  );
  assert.equal(collectExitCode([{ status: 'already_published' } as never]), 0);
  assert.equal(collectExitCode([{ status: 'skipped', reasonCode: 'PRE_OPEN' } as never]), 0);
  assert.equal(collectExitCode([{ status: 'skipped', reasonCode: 'ALREADY_ATTEMPTED' } as never]), 2);

  const identityRows: IdentitySequenceRow[] = ['run', 'capture', 'interpretation', 'observation', 'publication'].map(
    (tableName, index) => ({
      schemaName: 'public',
      tableName,
      columnName: 'id',
      sequenceName: `public.${tableName}_id_seq`,
      increment: '1',
      lastValue: String(index + 10),
      isCalled: true,
      maxId: String(index + 9),
    }),
  );
  assert.equal(assertIdentitySequenceSafety(identityRows).ok, true);
  const colliding = identityRows.map((row) =>
    row.tableName === 'run' ? { ...row, lastValue: '4', isCalled: true, maxId: '5' } : row,
  );
  const unsafe = assertIdentitySequenceSafety(colliding);
  assert.equal(unsafe.ok, false);
  assert.ok(unsafe.violations.includes('run.id:NEXT_NOT_ABOVE_MAX'));
  assert.equal(assertIdentitySequenceSafety(identityRows.filter((row) => row.tableName !== 'run')).ok, false);
});

test('shared populated recovery scenario has corrected history, isolated bad cell, gaps, fresh D3 and non-provisioning restored composition', async () => {
  const { scenario, state } = await createRecoveryScenario();
  const workDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-composition-test-'));
  try {
    const snapshot = await captureSemanticSnapshot(scenario.db, {
      config: scenario.config,
      asOf: RECOVERY_EVALUATED_AT,
      range: RECOVERY_INTERVAL,
    });
    const calendar = calendarSummary(snapshot.coverage);
    assert.deepEqual(calendar, {
      N: 8,
      A: 6,
      B: 5,
      C: 5,
      gaps: 2,
      failedOrQuarantined: 1,
    });
    assert.equal(snapshot.shoppingTwoSourceConfigs, 3);
    assert.equal(snapshot.sequenceSafety.ok, true);
    assert.equal(snapshot.sequenceSafety.requiredTablesPresent, true);
    assert.equal(snapshot.schemaMigrations.length, 3);
    assert.equal(
      snapshot.schemaMigrations.some((row) => row.filename === '0003_live_watchlist.sql'),
      true,
    );
    assert.equal(Object.values(snapshot.integrity).every((value) => value === 0), true);
    assert.equal(snapshot.historicalSlot.length >= 2, true);

    const corrected = snapshot.historicalSlot;
    const superseded = corrected.filter((row) => row.supersededAt !== null);
    const active = corrected.filter((row) => row.supersededAt === null);
    assert.ok(superseded.length > 0 && active.length > 0);
    const originalInterpretationIds = new Set(superseded.map((row) => row.interpretationId));
    const activeInterpretationIds = new Set(active.map((row) => row.interpretationId));
    assert.equal(activeInterpretationIds.size, 1);
    for (const id of activeInterpretationIds) assert.equal(originalInterpretationIds.has(id), false);
    const activeInterp = active[0]!.interpretationId;
    const originalInterp = superseded[0]!.interpretationId;
    assert.equal(active[0]!.supersedesId, originalInterp);
    assert.equal(active[0]!.decisionAction, 'correct');
    assert.equal(active[0]!.priorPublicationId, superseded[0]!.publicationId);
    assert.equal(active[0]!.newPublicationId, active[0]!.publicationId);
    assert.equal(active[0]!.runId, superseded[0]!.runId);
    assert.notEqual(active[0]!.priceMinor, superseded[0]!.priceMinor);
    const activeCaptures = active.map((row) => row.captureId).filter(Boolean).sort();
    const originalCaptures = superseded.map((row) => row.captureId).filter(Boolean).sort();
    assert.deepEqual(activeCaptures, originalCaptures);
    const activeVerified = active.map((row) => row.captureVerifiedAt).filter(Boolean).sort();
    const originalVerified = superseded.map((row) => row.captureVerifiedAt).filter(Boolean).sort();
    assert.deepEqual(activeVerified, originalVerified);
    assert.equal(active[0]!.interpretationId, activeInterp);
    assert.notEqual(activeInterp, originalInterp);

    const d2Runs = await sql<{ count: string }>`
      select count(*)::text as count from run where local_date = ${RECOVERY_DATES.d2}::date
    `.execute(scenario.db);
    assert.equal(d2Runs.rows[0]?.count, '0');
    const d1RegardSlot = snapshot.coverage.slots.find(
      (slot) => slot.sourceKey === 'regard' && slot.localDate === RECOVERY_DATES.d1,
    );
    assert.equal(d1RegardSlot?.decision, 'quarantined');
    assert.equal(d1RegardSlot?.flags.hasHistoricalDelivery, false);
    const d1Citilink = snapshot.history.filter(
      (row) => row.sourceKey === 'citilink' && row.localDate === RECOVERY_DATES.d1,
    );
    assert.equal(d1Citilink.length >= 1, true);
    const originStops = await sql<{ blocked: string }>`
      select count(*)::text as blocked from origin_safety where blocked_at is not null
    `.execute(scenario.db);
    assert.equal(originStops.rows[0]?.blocked, '0');

    // Copied-root composition without provisioning/migration/seeding.
    const copiedRoot = path.join(workDir, 'copied-evidence');
    await copyEvidenceRoot(scenario.evidenceDir, copiedRoot);
    const restoredClock = new SimulationClock(RECOVERY_EVALUATED_AT);
    const composed = createSimulationServices({
      targetUrl: scenario.target.url,
      db: scenario.db,
      evidenceDir: copiedRoot,
      config: scenario.config,
      clock: restoredClock,
    });
    const composedReport = await composed.report(RECOVERY_EVALUATED_AT, RECOVERY_INTERVAL);
    assert.deepEqual(composedReport, snapshot.coverage);

    // Missing/corrupt required bytes in the copied root block replay even though original root exists.
    const d3InterpretationId = state.d3Citilink.interpretationId;
    const d3PublicationId = state.d3Citilink.publicationId;
    assert.ok(d3InterpretationId && d3PublicationId);
    const bodyRow = await sql<{ storage_key: string; body_hash: string; size_bytes: string }>`
      select b.storage_key, b.sha256 as body_hash, b.size_bytes::text as size_bytes
      from observation o
      join stage_evidence se on se.stage_id = o.stage_id
      join capture c on c.id = se.capture_id
      join blob b on b.sha256 = c.body_hash
      where o.interpretation_id = ${d3InterpretationId}::bigint
      order by o.id limit 1
    `.execute(scenario.db);
    const body = bodyRow.rows[0]!;
    const copiedBodyPath = path.join(copiedRoot, body.storage_key);
    const originalBytes = await readFile(copiedBodyPath);
    const pubsBefore = await sql<{ count: string; active: string }>`
      select (select count(*)::text from publication) as count,
             (select id::text from publication where superseded_at is null and interpretation_id = ${d3InterpretationId}::bigint) as active
    `.execute(scenario.db);
    await rm(copiedBodyPath);
    await assert.rejects(
      () => composed.replay(d3InterpretationId, d3PublicationId),
      (error: unknown) => error instanceof DailyError && error.code === 'EVIDENCE_MISSING',
    );
    await writeFile(copiedBodyPath, originalBytes, { mode: 0o600 });
    const tampered = Buffer.from(originalBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    await writeFile(copiedBodyPath, tampered, { mode: 0o600 });
    await assert.rejects(
      () => composed.replay(d3InterpretationId, d3PublicationId),
      (error: unknown) => error instanceof DailyError && error.code === 'EVIDENCE_CORRUPT',
    );
    await writeFile(copiedBodyPath, originalBytes, { mode: 0o600 });
    const pubsAfter = await sql<{ count: string; active: string }>`
      select (select count(*)::text from publication) as count,
             (select id::text from publication where superseded_at is null and interpretation_id = ${d3InterpretationId}::bigint) as active
    `.execute(scenario.db);
    assert.deepEqual(pubsAfter.rows[0], pubsBefore.rows[0]);
    const readBack = await composed.inspect(d3InterpretationId);
    assert.equal(readBack.evidenceIntegrity.length > 0, true);
    assert.equal(readBack.evidenceIntegrity.every((entry) => entry.status === 'ok'), true);
    assert.equal(readBack.ledgerId, snapshot.identity.ledgerId);
    assert.equal(readBack.profile, 'simulation');
  } finally {
    await scenario.cleanup();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('checkpoint verifier checks archive, reviewed config, live dotfile and body sizes/hashes without a client', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-verify-checkpoint-'));
  try {
    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const dump = Buffer.from('custom-archive-placeholder');
    const watchlist = Buffer.from('{"watchlist":true}\n');
    const catalog = Buffer.from('{"catalog":true}\n');
    const dotfile = Buffer.from('{"format":1,"ledgerId":"ledger","storeId":"store","hash":"sha256","layout":"flat-v1"}\n');
    const body = Buffer.from('body bytes');
    const bodyHash = sha(body);
    await mkdir(path.join(dir, 'reviewed', 'catalog'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(dir, 'evidence'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, 'ledger.dump'), dump);
    await writeFile(path.join(dir, 'reviewed', 'watchlist-v1.json'), watchlist);
    await writeFile(path.join(dir, 'reviewed', 'catalog', 'watchlist-v1.json'), catalog);
    await writeFile(path.join(dir, 'evidence', '.ledger-evidence.json'), dotfile);
    await writeFile(path.join(dir, 'evidence', `${bodyHash}.bin`), body);
    const manifest = {
      format: 1,
      checkpointId: '20261219T000000Z-test',
      profile: 'live',
      ledgerId: 'ledger',
      schemaContract: 1,
      storeId: 'store',
      databaseArchive: { path: 'ledger.dump', bytes: String(dump.length), sha256: sha(dump) },
      reviewedFiles: {
        watchlist: { path: 'reviewed/watchlist-v1.json', bytes: String(watchlist.length), sha256: sha(watchlist) },
        catalog: { path: 'reviewed/catalog/watchlist-v1.json', bytes: String(catalog.length), sha256: sha(catalog) },
      },
      liveIdentity: {
        path: '.ledger-evidence.json',
        storeId: 'store',
        sha256: sha(dotfile),
        bytes: String(dotfile.length),
      },
      evidence: {
        entries: [
          {
            sha256: bodyHash,
            storageKey: `${bodyHash}.bin`,
            sizeBytes: String(body.length),
            status: 'backed_up',
            archivedBytes: String(body.length),
            verifiedSha256: bodyHash,
          },
        ],
      },
    };
    await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
    const verified = await verifyCheckpoint(dir);
    assert.equal(verified.verifiedBodyCount, 1);
    assert.equal(verified.verifiedBodyBytes, String(body.length));
    assert.equal(verified.dumpBytes, String(dump.length));

    await writeFile(path.join(dir, 'evidence', `${bodyHash}.bin`), Buffer.from('body bytez'));
    await assert.rejects(
      () => verifyCheckpoint(dir),
      (error: unknown) => error instanceof RecoveryError && error.code === 'CHECKPOINT_VERIFY_FAILED',
    );
    await writeFile(path.join(dir, 'evidence', `${bodyHash}.bin`), body);
    await writeFile(path.join(dir, 'evidence', '.ledger-evidence.json'), Buffer.from('{"format":1}\n'));
    await assert.rejects(
      () => verifyCheckpoint(dir),
      (error: unknown) => error instanceof RecoveryError && error.code === 'CHECKPOINT_VERIFY_FAILED',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('restore rehearsal refuses arguments and restore-target distinctness/empty predicates fail before any restore process', async () => {
  const argRefusal = await runRehearsalCli(['--target', 'postgres://user:pass@db.example/ledger']);
  assert.equal(argRefusal.exitCode, 4);
  const argBody = JSON.parse(argRefusal.stdout.trim()) as { status: string; code: string };
  assert.equal(argBody.status, 'refused');
  assert.equal(argBody.code, 'INVALID_USAGE');
  assert.doesNotMatch(argRefusal.stdout, /db\.example|password/);

  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    const parsedTarget = parseOperationalConnection(target.url);
    const source = parseOperationalConnection('postgres://postgres:postgres@127.0.0.1:1/postgres');
    assert.throws(
      () => assertRestoreTargetsDistinct({ source: parsedTarget, target: parsedTarget }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_EQUALS_SOURCE',
    );
    const handle = { id: 'same' };
    assert.throws(
      () =>
        assertRestoreTargetsDistinct({
          source: source,
          target: parsedTarget,
          sourceHandle: handle,
          targetHandle: handle,
        }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_HANDLE_REUSED',
    );
    assert.throws(
      () =>
        assertRestoreTargetsDistinct({
          source: source,
          target: parsedTarget,
          sourceEvidenceRoot: '/private/tmp/root',
          targetEvidenceRoot: '/private/tmp/root/nested',
        }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_EVIDENCE_OVERLAP',
    );
    const remote = parseOperationalConnection(
      'postgres://u:p@db.example:5432/ledger?sslmode=verify-full',
    );
    assert.throws(
      () => assertRestoreTargetsDistinct({ source: source, target: remote }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'RESTORE_TARGET_NOT_LOOPBACK',
    );

    await migrateToLatest(db, path.resolve('db/migrations'));
    const { assertFreshRestoreTarget } = await import('../scripts/lib/logical-backup.ts');
    await assert.rejects(
      () => assertFreshRestoreTarget(parsedTarget),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_NOT_EMPTY',
    );
  } finally {
    await closeDb(db);
    await target.stop();
  }
});
