import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { DailyError } from '../src/domain/errors.ts';
import { disableSourceStandalone } from '../src/domain/daily-ledger.ts';
import { LEDGER_SCHEMA_CONTRACT } from '../src/domain/profile-guard.ts';
import { attemptNeedsAttention, collectExitCode } from '../src/domain/daily-collect.ts';
import { buildManifest } from '../src/domain/reviewed-config.ts';
import {
  connectWriterClient,
  effectiveStartupStatementTimeoutMs,
  isTransientConnectFailure,
  runWithWriterSession,
  SessionError,
  type ConnectablePgClient,
} from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import {
  assertBackupRoots,
  assertFreshRestoreTarget,
  assertIdentitySequenceSafety,
  assertPathOutsideRepository,
  assertPrivateExistingDirectory,
  assertRestoreTargetsDistinct,
  checkpoint,
  classifyCheckpointOutcome,
  copyEvidenceInventory,
  entryHasPermittedReferenceAt,
  inspectEvidenceInventory,
  pathsOverlap,
  prepareCheckpoint,
  recheckEvidenceInventory,
  restoreCheckpointIntoFreshTarget,
  summarizeEvidenceInventory,
  verifyCheckpoint,
  writeBufferCompletely,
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
  historicalClosedSlotAccounting,
  matchesExpectedSourceSet,
  readReplayVerification,
  RECOVERY_DATES,
  RECOVERY_EVALUATED_AT,
  RECOVERY_INTERVAL,
  sameAppendCounts,
  slotAccountingProjection,
} from './helpers/recovery.ts';
import { createSimulationScenario } from './helpers/scenario.ts';
import { fixturePageBytes } from './helpers/scenario.ts';
import { responseBytes, SimulationClock } from '../src/domain/daily-simulation.ts';
import { loadReviewedConfigSnapshot } from '../scripts/lib/logical-backup.ts';
import type { MarketConfig } from '../src/domain/market-config.ts';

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
  config: MarketConfig,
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

async function writeSyntheticCheckpoint(
  rootDir: string,
  mutate?: (manifest: Record<string, any>) => void,
): Promise<{
  dir: string;
  manifest: Record<string, any>;
  bodyHash: string;
  bodyPath: string;
}> {
  const dump = Buffer.from('custom-archive-placeholder');
  const watchlist = Buffer.from('{\"watchlist\":true}\n');
  const catalog = Buffer.from('{\"catalog\":true}\n');
  const body = Buffer.from('body bytes');
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const bodyHash = sha(body);
  await mkdir(path.join(rootDir, 'reviewed', 'catalog'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(rootDir, 'evidence'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(rootDir, 'ledger.dump'), dump);
  await writeFile(path.join(rootDir, 'reviewed', 'watchlist-v1.json'), watchlist);
  await writeFile(path.join(rootDir, 'reviewed', 'catalog', 'watchlist-v1.json'), catalog);
  const bodyPath = path.join(rootDir, 'evidence', `${bodyHash}.bin`);
  await writeFile(bodyPath, body);
  const manifest: Record<string, any> = {
    format: 1,
    checkpointId: '20261219T000000Z-test',
    profile: 'simulation',
    ledgerId: 'ledger',
    schemaContract: LEDGER_SCHEMA_CONTRACT,
    storeId: null,
    evaluatedAt: '2031-03-08T00:00:00.000Z',
    databaseArchive: { path: 'ledger.dump', bytes: String(dump.length), sha256: sha(dump) },
    reviewedFiles: {
      watchlist: { path: 'reviewed/watchlist-v1.json', bytes: String(watchlist.length), sha256: sha(watchlist) },
      catalog: { path: 'reviewed/catalog/watchlist-v1.json', bytes: String(catalog.length), sha256: sha(catalog) },
    },
    liveIdentity: null,
    evidence: {
      entries: [
        {
          sha256: bodyHash,
          storageKey: `${bodyHash}.bin`,
          sizeBytes: String(body.length),
          blobRetainUntil: null,
          refs: [
            {
              kind: 'capture',
              id: '1',
              runId: '1',
              sourceKey: 'regard',
              policyId: null,
              capturedAt: '2031-03-01T00:00:00.000Z',
              classification: 'ordinary',
              permission: 'permitted',
              permittedUntil: '2031-03-31T00:00:00.000Z',
              reason: null,
            },
          ],
          status: 'backed_up',
          archivedBytes: String(body.length),
          verifiedSha256: bodyHash,
          reason: null,
        },
      ],
      counts: {
        rawHashCaptureCount: 1,
        captureReferenceCount: 1,
        dispatchHashReferenceCount: 0,
        bodylessCaptureCount: 0,
        bodylessOutcomeCount: 0,
        diagnosticFingerprints: 0,
        requiredRetainedReferences: 1,
        distinctRequiredHashes: 1,
        expiredReferences: 0,
        excludedReferences: 0,
        unresolvedAuthorization: 0,
        unreferencedBlobCount: 0,
        unreferencedPhysicalFileCount: 0,
      },
      statuses: { backed_up: 1, expired: 0, excluded: 0, missing: 0, corrupt: 0 },
      permittedEvidenceComplete: true,
      allReferencedBodiesBackedUp: true,
      evidence: 'complete',
    },
  };
  mutate?.(manifest);
  await writeFile(path.join(rootDir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  return { dir: rootDir, manifest, bodyHash, bodyPath };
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
    assert.equal(env['PGGSSENCMODE'], 'disable');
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
    assert.equal(brokenSummary.allReferencedBodiesBackedUp, false);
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
  const transientRetries: Array<[number, number]> = [];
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
      onRetry: (attempt, attempts) => {
        transientRetries.push([attempt, attempts]);
      },
    });
    assert.deepEqual(waits, [1000, 3000]);
    assert.equal(result.attempts, 3);
    return result;
  };
  const success = await transient();
  assert.deepEqual(transientRetries, [[2, 3], [3, 3]]);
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
    const singleRetries: Array<[number, number]> = [];
    assert.equal(isTransientConnectFailure(Object.assign(new Error('no'), { code })), false);
    await assert.rejects(() =>
      connectWriterClient('postgres://postgres:postgres@127.0.0.1:1/postgres', {
        attempts: 3,
        delaysMs: [1000, 3000],
        createClient: makeFactory([Object.assign(new Error('no'), { code })]),
        wait: async (ms) => {
          singleWaits.push(ms);
        },
        onRetry: (attempt, attempts) => {
          singleRetries.push([attempt, attempts]);
        },
      }),
    );
    assert.equal(singleWaits.length, 0);
    assert.equal(singleRetries.length, 0);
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
    assert.equal(snapshot.schemaMigrations.length, 4);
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

    const d3RunRow = await sql<{ runId: string }>`
      select i.run_id::text as "runId" from interpretation i
      where i.id = ${d3InterpretationId}::bigint
    `.execute(scenario.db);
    const replay = await scenario.replay(d3InterpretationId, d3PublicationId);
    assert.equal(replay.status, 'published');
    assert.ok(replay.interpretationId && replay.publicationId);
    const replayFacts = await readReplayVerification(scenario.db, {
      predecessorPublicationId: d3PublicationId!,
      replayInterpretationId: replay.interpretationId,
      replayPublicationId: replay.publicationId!,
      expectedRunId: d3RunRow.rows[0]!.runId,
    });
    assert.equal(replayFacts.runMatches, true);
    assert.equal(replayFacts.captureLinkMatches, true);
    assert.equal(replayFacts.predecessorSuperseded, true);
    assert.equal(replayFacts.soleActivePublicationMatches, true);
    assert.equal(replayFacts.expectedCaptureIds.length > 0, true);
    assert.deepEqual(replayFacts.linkedCaptureIds, replayFacts.expectedCaptureIds);
    const wrongReplayFacts = await readReplayVerification(scenario.db, {
      predecessorPublicationId: d3PublicationId!,
      replayInterpretationId: d3InterpretationId,
      replayPublicationId: d3PublicationId!,
      expectedRunId: '0',
    });
    assert.equal(wrongReplayFacts.runMatches, false);
    assert.equal(wrongReplayFacts.soleActivePublicationMatches, false);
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
      schemaContract: LEDGER_SCHEMA_CONTRACT,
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
            blobRetainUntil: null,
            refs: [
              {
                kind: 'capture',
                id: '1',
                runId: '1',
                sourceKey: 'regard',
                policyId: null,
                capturedAt: '2031-03-01T00:00:00.000Z',
                classification: 'ordinary',
                permission: 'permitted',
                permittedUntil: '2031-03-31T00:00:00.000Z',
                reason: null,
              },
            ],
            status: 'backed_up',
            archivedBytes: String(body.length),
            verifiedSha256: bodyHash,
            reason: null,
          },
        ],
        counts: {
          rawHashCaptureCount: 1,
          captureReferenceCount: 1,
          dispatchHashReferenceCount: 0,
          bodylessCaptureCount: 0,
          bodylessOutcomeCount: 0,
          diagnosticFingerprints: 0,
          requiredRetainedReferences: 1,
          distinctRequiredHashes: 1,
          expiredReferences: 0,
          excludedReferences: 0,
          unresolvedAuthorization: 0,
          unreferencedBlobCount: 0,
          unreferencedPhysicalFileCount: 0,
        },
        statuses: { backed_up: 1, expired: 0, excluded: 0, missing: 0, corrupt: 0 },
        permittedEvidenceComplete: true,
        allReferencedBodiesBackedUp: true,
        evidence: 'complete',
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
    assert.throws(
      () => parseOperationalConnection('postgres://u:p@db.example:5432/ledger?sslmode=verify-full'),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TLS_ROOT_CERT_REQUIRED',
    );
    const remote = parseOperationalConnection(
      'postgres://u:p@db.example:5432/ledger?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fca.pem',
    );
    assert.throws(
      () => assertRestoreTargetsDistinct({ source: source, target: remote }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'RESTORE_TARGET_NOT_LOOPBACK',
    );
    const sameDbOtherUser = parseOperationalConnection(
      `postgres://other:${encodeURIComponent(parsedTarget.password)}@${parsedTarget.host}:${parsedTarget.port}/${encodeURIComponent(parsedTarget.database)}?sslmode=disable`,
    );
    assert.throws(
      () => assertRestoreTargetsDistinct({ source: parsedTarget, target: sameDbOtherUser }),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_EQUALS_SOURCE',
    );

    await migrateToLatest(db, path.resolve('db/migrations'));
    await assert.rejects(
      () => assertFreshRestoreTarget(parsedTarget),
      (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_NOT_EMPTY',
    );
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('complete-write primitive advances through short writes and rejects zero progress', async () => {
  const data = Buffer.from('abcdefghij');
  const offsets: number[] = [];
  const chunks: Buffer[] = [];
  const shortHandle = {
    async write(buffer: Buffer, offset = 0, length = buffer.length): Promise<{ bytesWritten: number }> {
      offsets.push(offset);
      const step = Math.min(length, [2, 1, 3, 2][offsets.length - 1] ?? length);
      chunks.push(Buffer.from(buffer.subarray(offset, offset + step)));
      return { bytesWritten: step };
    },
  };
  await writeBufferCompletely(shortHandle, data, data.length);
  assert.equal(Buffer.concat(chunks).toString(), data.toString());
  assert.deepEqual(offsets, [0, 2, 3, 6, 8]);

  let zeroCalls = 0;
  await assert.rejects(
    () =>
      writeBufferCompletely(
        {
          async write() {
            zeroCalls += 1;
            return { bytesWritten: 0 };
          },
        },
        data,
        data.length,
      ),
    /WRITE_NO_PROGRESS/,
  );
  assert.equal(zeroCalls, 1);

  let invalidCalls = 0;
  await assert.rejects(
    () =>
      writeBufferCompletely(
        {
          async write() {
            invalidCalls += 1;
            return { bytesWritten: data.length + 1 };
          },
        },
        data,
        data.length,
      ),
    /WRITE_INVALID_PROGRESS/,
  );
  assert.equal(invalidCalls, 1);
});

test('path containment treats ..name children as inside and temporary pgpass directories canonically outside repository', async () => {
  assert.equal(pathsOverlap('/repo', '/repo/..backups'), true);
  assert.equal(pathsOverlap('/repo/..backups', '/repo'), true);
  assert.equal(pathsOverlap('/repo', '/repo/backups'), true);
  assert.equal(pathsOverlap('/repo', '/repo-sibling'), false);
  assert.equal(pathsOverlap('/repo', '/repo/..'), true);
  assert.throws(
    () => assertPathOutsideRepository('/repo/..backups', '/repo'),
    (error: unknown) => error instanceof RecoveryError && error.code === 'PATH_IN_REPOSITORY',
  );

  const workDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-path-test-'));
  const previousTmpdir = process.env.TMPDIR;
  const parsed = parseOperationalConnection('postgres://u:p@127.0.0.1:5432/ledger');
  try {
    const repoDir = path.join(workDir, 'repo');
    const evidenceDir = path.join(workDir, 'evidence');
    const dotChildBackup = path.join(repoDir, '..backups');
    await mkdir(repoDir, { mode: 0o700 });
    await chmod(repoDir, 0o700);
    await mkdir(evidenceDir, { mode: 0o700 });
    await chmod(evidenceDir, 0o700);
    await mkdir(dotChildBackup, { mode: 0o700 });
    await chmod(dotChildBackup, 0o700);
    await assert.rejects(
      () => assertBackupRoots(repoDir, evidenceDir, dotChildBackup),
      (error: unknown) => error instanceof RecoveryError && error.code === 'BACKUP_DIR_INVALID',
    );

    const dotTmpInsideRepo = path.join(path.resolve('.'), '..gpu-ledger-pass-tmp');
    await mkdir(dotTmpInsideRepo, { mode: 0o700 });
    process.env.TMPDIR = dotTmpInsideRepo;
    await assert.rejects(
      () => withTemporaryPgPass(parsed, async () => 'never'),
      (error: unknown) => error instanceof RecoveryError && error.code === 'PGPASS_LOCATION_REFUSED',
    );
    await rm(dotTmpInsideRepo, { recursive: true, force: true });
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;

    const outsideLinkParent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-pass-link-'));
    const symlinkTarget = path.join(path.resolve('.'), '..gpu-ledger-pass-target');
    const symlinkPath = path.join(outsideLinkParent, 'tmp-link');
    await mkdir(symlinkTarget, { mode: 0o700 });
    await symlink(symlinkTarget, symlinkPath);
    process.env.TMPDIR = symlinkPath;
    await assert.rejects(
      () => withTemporaryPgPass(parsed, async () => 'never'),
      (error: unknown) => error instanceof RecoveryError && error.code === 'PGPASS_LOCATION_REFUSED',
    );
    await rm(outsideLinkParent, { recursive: true, force: true });
    await rm(symlinkTarget, { recursive: true, force: true });
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    await rm(workDir, { recursive: true, force: true });
  }
});

test('committed reconciliation counts survive preparation and translated checkpoint failures without inferring zero', async () => {
  const reviewed = await loadReviewedConfigSnapshot();
  const clockScenario = await createSimulationScenario({ start: '2031-03-01T06:10:00.000Z' });
  try {
    await clockScenario.enroll('2031-03-01');
    await insertStaleRunningAttempt(clockScenario.db, clockScenario.config);
    clockScenario.setClock('2031-03-01T06:30:00.000Z');
    let wallCalls = 0;
    const failingClockCtx = {
      ...clockScenario.ctx,
      clock: {
        ...clockScenario.ctx.clock,
        async wall(): Promise<Date> {
          wallCalls += 1;
          if (wallCalls >= 2) throw new Error('clock read failed after reconciliation');
          return clockScenario.ctx.clock.wall();
        },
      },
    };
    const failed = await clockScenario
      .runSim((session) => prepareCheckpoint(session, failingClockCtx))
      .then(
        () => null,
        (error: unknown) => error,
      );
    assert.ok(failed instanceof Error);
    assert.match(failed.message, /clock read failed/);
    assert.equal((failed as Error & { reconciledAttempts?: number }).reconciledAttempts, 1);
    assert.equal((failed as Error & { newOriginStops?: number }).newOriginStops, 1);
    const stops = await sql<{ count: string }>`
      select count(*)::text as count from origin_safety where blocked_at is not null and block_reason = 'UNKNOWN_DISPATCH'
    `.execute(clockScenario.db);
    assert.equal(stops.rows[0]?.count, '1');
  } finally {
    await clockScenario.cleanup();
  }

  const ioScenario = await createSimulationScenario({ start: '2031-03-01T06:10:00.000Z' });
  const backupParent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-backup-readonly-'));
  try {
    await ioScenario.enroll('2031-03-01');
    await insertStaleRunningAttempt(ioScenario.db, ioScenario.config);
    ioScenario.setClock('2031-03-01T06:30:00.000Z');
    await chmod(backupParent, 0o500);
    const connection = parseOperationalConnection(ioScenario.target.url);
    const failure = await ioScenario
      .runSim((session) =>
        checkpoint(session, ioScenario.ctx, {
          reviewed,
          evidenceDir: ioScenario.ctx.evidenceDir!,
          backupParent,
          connection,
          pgDump: { program: 'pg_dump', version: 'pg_dump (PostgreSQL) 18.0', major: 18 },
        }),
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    assert.ok(failure instanceof RecoveryError);
    assert.equal(failure.code, 'BACKUP_DIR_IO');
    assert.equal((failure as RecoveryError & { reconciledAttempts?: number }).reconciledAttempts, 1);
    assert.equal((failure as RecoveryError & { newOriginStops?: number }).newOriginStops, 1);
    const stop = await sql<{ count: string }>`
      select count(*)::text as count from origin_safety where blocked_at is not null and block_reason = 'UNKNOWN_DISPATCH'
    `.execute(ioScenario.db);
    assert.equal(stop.rows[0]?.count, '1');
  } finally {
    await chmod(backupParent, 0o700).catch(() => {});
    await rm(backupParent, { recursive: true, force: true });
    await ioScenario.cleanup();
  }
});

test('writer session preserves operator statement_timeout baselines and does not send a startup override', async () => {
  assert.equal(effectiveStartupStatementTimeoutMs(0), 10_000);
  assert.equal(effectiveStartupStatementTimeoutMs(3_000), 3_000);
  assert.equal(effectiveStartupStatementTimeoutMs(20_000), 10_000);
  let seenConfig: pg.ClientConfig | undefined;
  await connectWriterClient('postgres://postgres:postgres@127.0.0.1:1/postgres', {
    createClient: (config) => {
      seenConfig = config;
      return {
        async connect() {},
        on() {
          return undefined;
        },
        async end() {},
      };
    },
  });
  assert.ok(seenConfig);
  assert.equal(Object.hasOwn(seenConfig!, 'statement_timeout'), false);

  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await sql`alter role postgres set statement_timeout = '7000ms'`.execute(db);
    const baseline = await runWithWriterSession(
      target.url,
      { requireSchema: false, verifyClock: false },
      async (session) => {
        const row = await sql<{ timeout: string }>`
          select setting as timeout from pg_settings where name = 'statement_timeout'
        `.execute(session.db);
        return row.rows[0]?.timeout;
      },
    );
    assert.equal(baseline.busy, false);
    if (!baseline.busy) assert.equal(baseline.value, '7000');

    await sql`alter role postgres set statement_timeout = '250ms'`.execute(db);
    const shorter = await runWithWriterSession(
      target.url,
      { requireSchema: false, verifyClock: false },
      async (session) => {
        const row = await sql<{ timeout: string }>`
          select setting as timeout from pg_settings where name = 'statement_timeout'
        `.execute(session.db);
        return row.rows[0]?.timeout;
      },
    );
    assert.equal(shorter.busy, false);
    if (!shorter.busy) assert.equal(shorter.value, '250');
    await assert.rejects(
      () =>
        runWithWriterSession(target.url, { requireSchema: false, verifyClock: false }, async (session) => {
          await sql`select pg_sleep(0.5)`.execute(session.db);
          return 'unexpected';
        }),
      (error: unknown) => (error as { code?: string }).code === '57014',
    );
  } finally {
    await sql`alter role postgres reset statement_timeout`.execute(db).catch(() => {});
    await closeDb(db);
    await target.stop();
  }
});

test('checkpoint verifier requires internally consistent format-1 evidence and rejects symlinked bodies', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-verifier-contract-'));
  try {
    const valid = await writeSyntheticCheckpoint(path.join(workDir, 'valid'));
    const verified = await verifyCheckpoint(valid.dir);
    assert.equal(verified.verifiedBodyCount, 1);

    const rejectCase = async (name: string, mutate: (manifest: Record<string, any>) => void) => {
      const fixture = await writeSyntheticCheckpoint(path.join(workDir, name), mutate);
      await assert.rejects(
        () => verifyCheckpoint(fixture.dir),
        (error: unknown) => error instanceof RecoveryError && error.code === 'CHECKPOINT_VERIFY_FAILED',
        name,
      );
      return fixture;
    };
    await rejectCase('missing-section', (manifest) => {
      delete manifest.evidence;
    });
    await rejectCase('missing-array', (manifest) => {
      manifest.evidence.entries = {};
    });
    await rejectCase('unknown-status', (manifest) => {
      manifest.evidence.entries[0].status = 'unknown';
    });
    await rejectCase('duplicate-hash', (manifest) => {
      manifest.evidence.entries.push({ ...manifest.evidence.entries[0] });
      manifest.evidence.counts.captureReferenceCount = 2;
      manifest.evidence.counts.rawHashCaptureCount = 2;
      manifest.evidence.counts.requiredRetainedReferences = 2;
      manifest.evidence.counts.distinctRequiredHashes = 1;
      manifest.evidence.counts.duplicateCheck = 0;
      manifest.evidence.statuses.backed_up = 2;
    });
    await rejectCase('size-contradiction', (manifest) => {
      manifest.evidence.entries[0].sizeBytes = '999';
      manifest.evidence.entries[0].archivedBytes = '999';
    });
    await rejectCase('count-mismatch', (manifest) => {
      manifest.evidence.counts.requiredRetainedReferences = 0;
    });
    await rejectCase('summary-mismatch', (manifest) => {
      manifest.evidence.permittedEvidenceComplete = false;
    });
    await rejectCase('evidence-state-mismatch', (manifest) => {
      manifest.evidence.evidence = 'policy_limited';
    });

    const policyLimited = await writeSyntheticCheckpoint(path.join(workDir, 'policy-limited'), (manifest) => {
      const entry = manifest.evidence.entries[0];
      entry.status = 'expired';
      entry.archivedBytes = '0';
      entry.verifiedSha256 = null;
      entry.reason = 'RETENTION_EXPIRED';
      entry.refs[0].permission = 'expired';
      manifest.evidence.counts.requiredRetainedReferences = 0;
      manifest.evidence.counts.distinctRequiredHashes = 0;
      manifest.evidence.counts.expiredReferences = 1;
      manifest.evidence.statuses = { backed_up: 0, expired: 1, excluded: 0, missing: 0, corrupt: 0 };
      manifest.evidence.permittedEvidenceComplete = true;
      manifest.evidence.allReferencedBodiesBackedUp = false;
      manifest.evidence.evidence = 'policy_limited';
    });
    await rm(policyLimited.bodyPath);
    const policyVerified = await verifyCheckpoint(policyLimited.dir);
    assert.equal(policyVerified.verifiedBodyCount, 0);

    const partial = await writeSyntheticCheckpoint(path.join(workDir, 'partial'), (manifest) => {
      const entry = manifest.evidence.entries[0];
      entry.status = 'missing';
      entry.blobRetainUntil = null;
      entry.archivedBytes = '0';
      entry.verifiedSha256 = null;
      entry.reason = 'BODY_FILE_MISSING';
      manifest.evidence.statuses = { backed_up: 0, expired: 0, excluded: 0, missing: 1, corrupt: 0 };
      manifest.evidence.permittedEvidenceComplete = false;
      manifest.evidence.allReferencedBodiesBackedUp = false;
      manifest.evidence.evidence = 'partial';
    });
    await rm(partial.bodyPath);
    const partialVerified = await verifyCheckpoint(partial.dir);
    assert.equal(partialVerified.verifiedBodyCount, 0);

    const symlinkDir = path.join(workDir, 'symlink-body');
    const symlinkFixture = await writeSyntheticCheckpoint(symlinkDir);
    const survivingSource = path.join(workDir, 'surviving-source.bin');
    await writeFile(survivingSource, await readFile(symlinkFixture.bodyPath));
    await rm(symlinkFixture.bodyPath);
    await symlink(survivingSource, symlinkFixture.bodyPath);
    await assert.rejects(
      () => verifyCheckpoint(symlinkFixture.dir),
      (error: unknown) => error instanceof RecoveryError && error.code === 'CHECKPOINT_VERIFY_FAILED',
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('retention recheck, literal summary flags, orphan scan failure and restore destination preflight', async () => {
  const { scenario } = await createRecoveryScenario();
  const workDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-retention-recheck-'));
  try {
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
    assert.equal(failedDay.results.find((row) => row.sourceKey === 'regard')?.status, 'failed');
    const copyRoot = path.join(workDir, 'root');
    await copyEvidenceRoot(scenario.evidenceDir, copyRoot);
    const baselineTime = new Date('2031-03-08T00:00:00.000Z');
    const baseline = await inspectEvidenceInventory(scenario.db, scenario.ctx, baselineTime, copyRoot);
    const baselineSummary = summarizeEvidenceInventory(baseline);
    assert.equal(baselineSummary.permittedEvidenceComplete, true);
    assert.equal(baselineSummary.allReferencedBodiesBackedUp, true);
    assert.equal(baselineSummary.evidenceState, 'complete');

    const failedEntry = baseline.entries.find((entry) =>
      entry.refs.some((ref) => ref.classification === 'failed_diagnostic'),
    );
    assert.ok(failedEntry);
    const failedRef = failedEntry.refs.find((ref) => ref.classification === 'failed_diagnostic')!;
    const failedDeadline = new Date(failedRef.permittedUntil!);
    assert.equal(
      failedDeadline.getTime() - new Date(failedRef.capturedAt).getTime(),
      7 * 24 * 60 * 60 * 1000,
    );
    const beforeFailed = await recheckEvidenceInventory(
      scenario.db,
      scenario.ctx,
      baseline,
      new Date(failedDeadline.getTime() - 1),
    );
    assert.equal(beforeFailed.entries.find((entry) => entry.sha256 === failedEntry.sha256)?.status, 'backed_up');
    const atFailed = await recheckEvidenceInventory(scenario.db, scenario.ctx, baseline, failedDeadline);
    const atFailedEntry = atFailed.entries.find((entry) => entry.sha256 === failedEntry.sha256)!;
    assert.equal(atFailedEntry.status, 'expired');
    assert.equal(atFailedEntry.refs.find((ref) => ref.classification === 'failed_diagnostic')?.reason, 'DIAGNOSTIC_RETENTION_EXPIRED');

    const laterTime = new Date('2031-04-02T12:00:00.000Z');
    const later = await recheckEvidenceInventory(scenario.db, scenario.ctx, baseline, laterTime);
    assert.equal(later.entries.filter((entry) => entry.status === 'backed_up').length, 6);
    assert.equal(later.entries.filter((entry) => entry.status === 'expired').length, 2);
    const laterSummary = summarizeEvidenceInventory(later);
    assert.equal(laterSummary.permittedEvidenceComplete, true);
    assert.equal(laterSummary.allReferencedBodiesBackedUp, false);
    assert.equal(laterSummary.evidenceState, 'policy_limited');
    const laterOutcome = classifyCheckpointOutcome({
      permittedEvidenceComplete: laterSummary.permittedEvidenceComplete,
      evidenceState: laterSummary.evidenceState,
      reconciledAttempts: 0,
      newOriginStops: 0,
    });
    assert.equal(laterOutcome.exitCode, 0);
    assert.equal(laterOutcome.code, 'POLICY_LIMITED');

    const mixed = later.entries.find(
      (entry) =>
        entry.status === 'backed_up' &&
        entry.refs.some((ref) => ref.permission === 'permitted') &&
        entry.refs.some((ref) => ref.permission === 'expired'),
    );
    assert.ok(mixed);
    const mixedOnlySummary = summarizeEvidenceInventory({ entries: [mixed], counts: later.counts });
    assert.equal(mixedOnlySummary.permittedEvidenceComplete, true);
    assert.equal(mixedOnlySummary.allReferencedBodiesBackedUp, true);
    assert.equal(mixedOnlySummary.evidenceState, 'policy_limited');
    assert.equal(entryHasPermittedReferenceAt(mixed.refs, laterTime), true);
    const mixedDeadlines = mixed.refs.map((ref) => Date.parse(ref.permittedUntil!));
    assert.equal(
      entryHasPermittedReferenceAt(mixed.refs, new Date(Math.max(...mixedDeadlines))),
      false,
    );
    const mixedLastDeadline = new Date(Math.max(...mixedDeadlines));
    const mixedAtLater = await recheckEvidenceInventory(scenario.db, scenario.ctx, baseline, laterTime);
    assert.equal(mixedAtLater.entries.find((entry) => entry.sha256 === mixed.sha256)?.status, 'backed_up');
    const mixedAtDeadline = await recheckEvidenceInventory(scenario.db, scenario.ctx, baseline, mixedLastDeadline);
    assert.equal(mixedAtDeadline.entries.find((entry) => entry.sha256 === mixed.sha256)?.status, 'expired');

    const expiredSingle = later.entries.find(
      (entry) =>
        entry.status === 'expired' &&
        entry.refs.length > 0 &&
        entry.refs.every((ref) => ref.permittedUntil === entry.refs[0]!.permittedUntil),
    );
    assert.ok(expiredSingle);
    const expiredOnlySummary = summarizeEvidenceInventory({ entries: [expiredSingle], counts: later.counts });
    assert.equal(expiredOnlySummary.permittedEvidenceComplete, true);
    assert.equal(expiredOnlySummary.allReferencedBodiesBackedUp, false);
    assert.equal(expiredOnlySummary.evidenceState, 'policy_limited');
    const expiredOutcome = classifyCheckpointOutcome({
      permittedEvidenceComplete: expiredOnlySummary.permittedEvidenceComplete,
      evidenceState: expiredOnlySummary.evidenceState,
      reconciledAttempts: 0,
      newOriginStops: 0,
    });
    assert.equal(expiredOutcome.exitCode, 0);

    // Earlier retain_until changed after the snapshot is respected by recheck, never extending permission.
    const ceiling = new Date('2031-03-10T00:00:00.000Z');
    await sql`update blob set retain_until = ${ceiling.toISOString()}::timestamptz where sha256 = ${mixed.sha256}`.execute(scenario.db);
    try {
      const atCeiling = await recheckEvidenceInventory(scenario.db, scenario.ctx, baseline, ceiling);
      const ceilingEntry = atCeiling.entries.find((entry) => entry.sha256 === mixed.sha256)!;
      assert.equal(ceilingEntry.status, 'expired');
      assert.equal(ceilingEntry.refs.every((ref) => ref.reason === 'BLOB_RETAIN_UNTIL_REACHED'), true);
    } finally {
      await sql`update blob set retain_until = null where sha256 = ${mixed.sha256}`.execute(scenario.db);
    }

    // Diagnostic fingerprint without retained bytes is excluded, not a missing referenced body.
    const fingerprintHash = 'f'.repeat(64);
    const fingerprintEntry = {
      sha256: fingerprintHash,
      storageKey: null,
      sizeBytes: null,
      blobRetainUntil: null,
      refs: [
        {
          kind: 'dispatch' as const,
          id: '9',
          runId: '9',
          sourceKey: 'regard',
          policyId: null,
          capturedAt: '2031-03-08T00:00:00.000Z',
          classification: 'diagnostic_fingerprint' as const,
          permission: 'excluded' as const,
          permittedUntil: null,
          reason: 'DISPATCH_FINGERPRINT_NOT_RETAINED',
        },
      ],
      status: 'excluded' as const,
      archivedBytes: '0',
      verifiedSha256: null,
      reason: 'DISPATCH_FINGERPRINT_NOT_RETAINED',
    };
    const diagnosticOnlySummary = summarizeEvidenceInventory({
      entries: [fingerprintEntry],
      counts: later.counts,
    });
    assert.equal(diagnosticOnlySummary.permittedEvidenceComplete, true);
    assert.equal(diagnosticOnlySummary.allReferencedBodiesBackedUp, true);
    assert.equal(diagnosticOnlySummary.evidenceState, 'policy_limited');

    await assert.rejects(
      () => inspectEvidenceInventory(scenario.db, scenario.ctx, baselineTime, path.join(workDir, 'missing-root')),
      (error: unknown) => error instanceof RecoveryError && error.code === 'EVIDENCE_INVENTORY_IO',
    );

    // Restore helper rejects an invalid/nonempty destination before any pg_restore invocation.
    const target = await createFixtureDatabase();
    try {
      const checkpointFixture = await writeSyntheticCheckpoint(path.join(workDir, 'restore-checkpoint'));
      const targetConnection = parseOperationalConnection(target.url);
      const nonEmptyEvidence = path.join(workDir, 'nonempty-target-evidence');
      await mkdir(nonEmptyEvidence, { mode: 0o700 });
      await chmod(nonEmptyEvidence, 0o700);
      await writeFile(path.join(nonEmptyEvidence, 'unexpected.txt'), 'occupied');
      await assert.rejects(
        () =>
          restoreCheckpointIntoFreshTarget({
            checkpointDir: checkpointFixture.dir,
            targetConnection,
            targetEvidenceDir: nonEmptyEvidence,
            pgRestore: { program: '/nonexistent/pg_restore' },
            evaluationTime: new Date('2031-03-08T00:00:00.000Z'),
          }),
        (error: unknown) => error instanceof RecoveryError && error.code === 'TARGET_EVIDENCE_NOT_EMPTY',
      );
      await assertFreshRestoreTarget(targetConnection);
    } finally {
      await target.stop();
    }
  } finally {
    await scenario.cleanup();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('withTemporaryPgPass surfaces sanitized cleanup failures without leaking secrets or masking body errors', async () => {
  const parsed = parseOperationalConnection('postgres://user:secret-pass@127.0.0.1:5432/ledger');
  const originalConsoleError = console.error;
  const warnings: string[] = [];
  console.error = (...args: unknown[]) => {
    warnings.push(args.map((value) => String(value)).join(' '));
  };
  let dir = '';
  try {
    await assert.rejects(
      () =>
        withTemporaryPgPass(parsed, async (passfilePath) => {
          dir = path.dirname(passfilePath);
          await chmod(dir, 0o500);
          throw new Error('simulated body failure');
        }),
      /simulated body failure/,
    );
    assert.equal(warnings.some((line) => line.includes('PGPASS_CLEANUP_FAILED')), true);
    assert.equal(
      warnings.every((line) => !line.includes('secret-pass') && !line.includes(dir)),
      true,
    );
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
    dir = '';
    warnings.length = 0;

    await assert.rejects(
      () =>
        withTemporaryPgPass(parsed, async (passfilePath) => {
          dir = path.dirname(passfilePath);
          await chmod(dir, 0o500);
          return 'body succeeded';
        }),
      (error: unknown) =>
        error instanceof RecoveryError &&
        error.code === 'PGPASS_CLEANUP_FAILED' &&
        !error.message.includes('secret-pass') &&
        (dir === '' || !error.message.includes(dir)),
    );
  } finally {
    console.error = originalConsoleError;
    if (dir) {
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test('recovery rehearsal helpers enforce two-source D4 sets, full no-work counts and stable closed-slot accounting', () => {
  const expected = ['citilink', 'regard'];
  assert.equal(
    matchesExpectedSourceSet([{ sourceKey: 'regard' }, { sourceKey: 'citilink' }], expected),
    true,
  );
  assert.equal(matchesExpectedSourceSet([{ sourceKey: 'regard' }], expected), false);
  assert.equal(matchesExpectedSourceSet([{ sourceKey: 'regard' }, { sourceKey: 'regard' }], expected), false);
  assert.equal(
    matchesExpectedSourceSet(
      [{ sourceKey: 'regard' }, { sourceKey: 'citilink' }, { sourceKey: 'extra' }],
      expected,
    ),
    false,
  );
  const counts = {
    runs: '1',
    captures: '2',
    interpretations: '3',
    observations: '4',
    publications: '5',
    reservations: '6',
    outcomes: '7',
    blobs: '8',
  };
  assert.equal(sameAppendCounts(counts, { ...counts }), true);
  assert.equal(sameAppendCounts(counts, { ...counts, reservations: '7' }), false);
  assert.equal(sameAppendCounts(counts, { ...counts, outcomes: '8' }), false);
  assert.equal(sameAppendCounts(counts, { ...counts, reservations: '6', blobs: '9' }), false);

  const baseSlot = {
    enrollmentId: 'e',
    scopeId: 's',
    sourceKey: 'regard',
    policyId: 'p',
    localDate: '2031-03-02',
    timezone: 'Europe/Moscow',
    slotKey: '2031-03-01T21:00:00.000Z',
    opensAt: '2031-03-02T06:00:00.000Z',
    closesAt: '2031-03-02T21:00:00.000Z',
    versions: {
      boundaryVersion: 1,
      boundaryDigest: 'a'.repeat(64),
      adapterBuild: 'regard@2.0.0',
      rulesVersion: '2',
      catalogVersion: '1',
      expectedRequests: 3,
    },
    window: 'closed' as const,
    acquisition: 'complete' as const,
    decision: 'accepted' as const,
    publication: 'on-time' as const,
    display: { code: 'OK', label: 'OK' },
    attemptCount: 1,
    latestRunId: 'r1',
    attempts: [],
    counters: {
      reservations: 3,
      outcomes: 3,
      captured: 3,
      transportErrors: 0,
      httpErrors: 0,
      blocked: 0,
      invalidResponses: 0,
      late: 0,
      notSent: 0,
      unknown: 0,
      pendingReservations: 0,
    },
    acquisitionRunId: 'r1',
    acquisitionStartedAt: '2031-03-02T06:10:00.000Z',
    acquisitionCompletedAt: '2031-03-02T06:10:01.000Z',
    originalInterpretationId: 'i1',
    originalInterpretationState: 'accepted',
    firstPublication: {
      publicationId: 'pub1',
      interpretationId: 'i1',
      runId: 'r1',
      publishedAt: '2031-03-02T06:15:00.000Z',
    },
    flags: {
      enabledNow: true,
      disabledDuringWindow: 'none' as const,
      policyHistoryInconsistent: false,
      originStopNow: false,
      originStopDuringWindow: false,
      interrupted: false,
      overdue: false,
      corrected: false,
      approvedLater: false,
      replayed: false,
      policyDisabledAtAttempt: false,
      hasOutstandingReview: false,
      hasHistoricalDelivery: true,
    },
    measures: { completeInWindow: true, firstPublishedInWindow: true, acceptedNow: true },
    acceptedPublication: {
      publicationId: 'pub1',
      interpretationId: 'i1',
      runId: 'r1',
      publishedAt: '2031-03-02T06:15:00.000Z',
    },
    effectiveInterpretationId: 'i1',
    publicationCount: 1,
    supersededPublicationCount: 0,
    latestCandidate: null,
    decisionReasons: [],
    outstandingReviewIds: [],
  };
  const otherSlot = { ...baseSlot, sourceKey: 'citilink', scopeId: 's2', enrollmentId: 'e2', slotKey: '2031-03-01T21:00:00.000Z' };
  const beforeReport = { slots: [baseSlot, otherSlot] } as never;
  const before = historicalClosedSlotAccounting(beforeReport);
  const replacementReport = {
    slots: [
      {
        ...baseSlot,
        effectiveInterpretationId: 'i2',
        acceptedPublication: {
          publicationId: 'pub2',
          interpretationId: 'i2',
          runId: 'r1',
          publishedAt: '2031-03-06T05:30:00.000Z',
        },
        publicationCount: 2,
        supersededPublicationCount: 1,
        latestCandidate: { interpretationId: 'i2' },
        decisionReasons: ['REPLAYED'],
        flags: { ...baseSlot.flags, corrected: true, replayed: true },
      },
      otherSlot,
    ],
  } as never;
  assert.deepEqual(historicalClosedSlotAccounting(replacementReport), before);
  for (const mutated of [
    { ...baseSlot, publication: 'late' },
    { ...baseSlot, acquisition: 'incomplete' },
    { ...baseSlot, decision: 'quarantined' },
    { ...baseSlot, firstPublication: null },
    { ...baseSlot, measures: { ...baseSlot.measures, acceptedNow: false } },
    { ...baseSlot, flags: { ...baseSlot.flags, hasHistoricalDelivery: false } },
  ]) {
    const changed = historicalClosedSlotAccounting({ slots: [mutated, otherSlot] } as never);
    assert.notEqual(JSON.stringify(changed), JSON.stringify(before));
  }
});
