import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { createSessionClock, type DailyContext } from '../src/domain/daily-clock.js';
import { DailyError } from '../src/domain/errors.js';
import { readVerifiedEvidence } from '../src/domain/evidence.js';
import { initializeLiveEvidenceRoot, verifyLiveEvidenceRoot } from '../src/domain/live-evidence.js';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.js';
import { responseBytes } from '../src/domain/daily-simulation.js';
import { loadReviewedConfigSnapshot } from './lib/logical-backup.js';
import { loadMarketConfig } from '../src/domain/market-config.js';
import { createFixtureDatabase, type DatabaseTarget } from './lib/embedded-db.js';
import {
  connectionToUrl,
  inspectPgTool,
  parseOperationalConnection,
  RecoveryError,
  type ParsedPostgresConnection,
  type PgToolVersionInfo,
} from './lib/pg-tools.js';
import {
  assertIdentitySequenceSafety,
  assertRestoreTargetsDistinct,
  checkpoint,
  readIdentitySequenceState,
  readServerIdentity,
  restoreCheckpointIntoFreshTarget,
  verifyCheckpoint,
} from './lib/logical-backup.js';
import {
  RECOVERY_D4_OPEN_AT,
  RECOVERY_DATES,
  RECOVERY_EVALUATED_AT,
  RECOVERY_INTERVAL,
  captureSemanticSnapshot,
  calendarSummary,
  compareSemanticSnapshots,
  createRecoveryScenario,
  createSimulationServices,
  historicalClosedSlotAccounting,
  matchesExpectedSourceSet,
  readReplayVerification,
  sameAppendCounts,
  verifyRestoredEvidenceClosure,
  type RecoveryScenarioState,
} from '../tests/helpers/recovery.js';

const REQUIRED_MAJOR = 18;

function emit(value: unknown): void {
  console.log(JSON.stringify(value));
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
}

async function writeBytesPrivate(filePath: string, bytes: Uint8Array): Promise<void> {
  await writeFile(filePath, bytes, { mode: 0o600, flag: 'wx' });
  await chmod(filePath, 0o600);
}

interface ChildResult {
  exitCode: number | null;
  stdout: string;
}

function runNodeScript(script: string, env: Record<string, string>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let settled = false;
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: path.resolve('.'),
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 16384) stdout += chunk.slice(0, 16384 - stdout.length);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      reject(
        new RecoveryError('REHEARSAL_CHILD_START_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'live-checkpoint',
          info: { errorCode: typeof error.code === 'string' ? error.code : 'UNKNOWN' },
        }),
      );
    });
    child.once('close', (exitCode) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stdout });
    });
  });
}

function safeChildEnvironment(input: {
  databaseUrl: string;
  evidenceDir: string;
  backupDir: string;
  binDir?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL: input.databaseUrl,
    GPU_LEDGER_EVIDENCE_DIR: input.evidenceDir,
    GPU_LEDGER_BACKUP_DIR: input.backupDir,
  };
  if (process.env.HOME) env['HOME'] = process.env.HOME;
  if (process.env.TMPDIR) env['TMPDIR'] = process.env.TMPDIR;
  if (input.binDir) env['GPU_LEDGER_PG_BIN'] = input.binDir;
  return env;
}

interface RehearsalContext {
  tools: { dump: PgToolVersionInfo; restore: PgToolVersionInfo };
  binDir?: string;
  parentDir: string;
  targets: DatabaseTarget[];
  partial: Record<string, unknown>;
}

async function findD3Body(
  db: ReturnType<typeof createDb>,
  interpretationId: string,
): Promise<{ captureId: string; bodyHash: string; storageKey: string; sizeBytes: string }> {
  const rows = await sql<{
    capture_id: string;
    body_hash: string;
    storage_key: string;
    size_bytes: string;
  }>`
    select c.id::text as capture_id, c.body_hash, b.storage_key, b.size_bytes::text as size_bytes
    from observation o
    join stage_evidence se on se.stage_id = o.stage_id
    join capture c on c.id = se.capture_id
    join blob b on b.sha256 = c.body_hash
    where o.interpretation_id = ${interpretationId}::bigint
      and c.body_hash is not null
    order by o.id
    limit 1
  `.execute(db);
  const row = rows.rows[0];
  if (!row) {
    throw new RecoveryError('REHEARSAL_BODY_NOT_FOUND', {
      status: 'error',
      exitCode: 1,
      stage: 'negative-evidence',
    });
  }
  return {
    captureId: row.capture_id,
    bodyHash: row.body_hash,
    storageKey: row.storage_key,
    sizeBytes: row.size_bytes,
  };
}

async function readAppendCounts(db: ReturnType<typeof createDb>): Promise<{
  runs: string;
  captures: string;
  interpretations: string;
  observations: string;
  publications: string;
  reservations: string;
  outcomes: string;
  blobs: string;
}> {
  const result = await sql<{
    runs: string;
    captures: string;
    interpretations: string;
    observations: string;
    publications: string;
    reservations: string;
    outcomes: string;
    blobs: string;
  }>`
    select
      (select count(*)::text from run) as runs,
      (select count(*)::text from capture) as captures,
      (select count(*)::text from interpretation) as interpretations,
      (select count(*)::text from observation) as observations,
      (select count(*)::text from publication) as publications,
      (select count(*)::text from dispatch_event where phase = 'reserved') as reservations,
      (select count(*)::text from dispatch_event where phase = 'outcome') as outcomes,
      (select count(*)::text from blob) as blobs
  `.execute(db);
  const row = result.rows[0];
  return {
    runs: row?.runs ?? '0',
    captures: row?.captures ?? '0',
    interpretations: row?.interpretations ?? '0',
    observations: row?.observations ?? '0',
    publications: row?.publications ?? '0',
    reservations: row?.reservations ?? '0',
    outcomes: row?.outcomes ?? '0',
    blobs: row?.blobs ?? '0',
  };
}

async function activePublicationFor(
  db: ReturnType<typeof createDb>,
  interpretationId: string,
): Promise<{ id: string; interpretation_id: string; run_id: string; scheduled_for: Date }> {
  const result = await sql<{
    id: string;
    interpretation_id: string;
    run_id: string;
    scheduled_for: Date;
  }>`
    select p.id::text as id, p.interpretation_id::text as interpretation_id,
           i.run_id::text as run_id, p.scheduled_for
    from publication p join interpretation i on i.id = p.interpretation_id
    where p.interpretation_id = ${interpretationId}::bigint and p.superseded_at is null
    order by p.id desc limit 1
  `.execute(db);
  const row = result.rows[0];
  if (!row) {
    throw new RecoveryError('REHEARSAL_ACTIVE_PUBLICATION_NOT_FOUND', {
      status: 'error',
      exitCode: 1,
      stage: 'replay',
    });
  }
  return { ...row, scheduled_for: new Date(row.scheduled_for) };
}

async function runSimulationLeg(
  ctx: RehearsalContext,
): Promise<Record<string, unknown>> {
  const simBackupDir = path.join(ctx.parentDir, 'sim-backup');
  const simTargetEvidenceDir = path.join(ctx.parentDir, 'sim-target-evidence');
  await ensurePrivateDir(simBackupDir);
  const { scenario, state } = await createRecoveryScenario();
  let scenarioCleaned = false;
  let target: DatabaseTarget | null = null;
  let restoredDb: ReturnType<typeof createDb> | null = null;
  let archiveHidden = false;
  let archiveEvidenceDir = '';
  try {
    const sourceSnapshot = await captureSemanticSnapshot(scenario.db, {
      config: scenario.config,
      asOf: RECOVERY_EVALUATED_AT,
      range: RECOVERY_INTERVAL,
    });
    const calendar = calendarSummary(sourceSnapshot.coverage);
    if (
      calendar.N !== 8 ||
      calendar.B < 5 ||
      calendar.C < 5 ||
      calendar.gaps !== 2 ||
      calendar.failedOrQuarantined < 1 ||
      sourceSnapshot.shoppingTwoSourceConfigs < 1 ||
      sourceSnapshot.historicalSlot.length < 2
    ) {
      throw new RecoveryError('REHEARSAL_SCENARIO_PRECONDITION', {
        status: 'error',
        exitCode: 1,
        stage: 'scenario',
        info: { calendar },
      });
    }
    const sourceConnection = parseOperationalConnection(scenario.target.url);
    const sourceServer = await readServerIdentity(sourceConnection);
    const checkpointResult = await scenario.runSim((session) =>
      checkpoint(session, scenario.ctx, {
        reviewed: scenario.reviewed,
        evidenceDir: scenario.evidenceDir,
        backupParent: simBackupDir,
        connection: sourceConnection,
        pgDump: {
          program: ctx.tools.dump.program,
          version: ctx.tools.dump.version,
          major: ctx.tools.dump.major,
        },
      }),
    );
    const cpSummary = checkpointResult.summary;
    if (
      checkpointResult.exitCode !== 0 ||
      cpSummary.databaseDump !== 'complete' ||
      cpSummary.evidence !== 'complete' ||
      !cpSummary.permittedEvidenceComplete ||
      cpSummary.missingHashes !== 0 ||
      cpSummary.corruptHashes !== 0
    ) {
      throw new RecoveryError('REHEARSAL_CHECKPOINT_INCOMPLETE', {
        status: 'error',
        exitCode: 1,
        stage: 'checkpoint',
        info: {
          exitCode: checkpointResult.exitCode,
          evidence: cpSummary.evidence,
          missingHashes: cpSummary.missingHashes,
          corruptHashes: cpSummary.corruptHashes,
        },
      });
    }
    ctx.partial['dumpBytes'] = cpSummary.dumpBytes;
    ctx.partial['authorizedBodies'] = cpSummary.backedUpHashes;

    target = await createFixtureDatabase();
    ctx.targets.push(target);
    const targetConnection = parseOperationalConnection(target.url);
    assertRestoreTargetsDistinct({
      source: sourceConnection,
      target: targetConnection,
      sourceHandle: scenario.target,
      targetHandle: target,
      sourceEvidenceRoot: scenario.evidenceDir,
      targetEvidenceRoot: simTargetEvidenceDir,
    });
    const targetServer = await readServerIdentity(targetConnection);
    if (targetServer.port === sourceServer.port && targetServer.database === sourceServer.database) {
      throw new RecoveryError('TARGET_EQUALS_SOURCE', {
        status: 'error',
        exitCode: 1,
        stage: 'target-check',
      });
    }
    ctx.partial['tools'] = {
      dumpMajor: ctx.tools.dump.major,
      restoreMajor: ctx.tools.restore.major,
      sourceServer: sourceServer.serverVersion,
      targetServer: targetServer.serverVersion,
    };

    const sourceEvidencePath = path.resolve(scenario.evidenceDir);
    await scenario.cleanup();
    scenarioCleaned = true;
    const sourceStillPresent = await lstat(sourceEvidencePath).then(() => true).catch(() => false);
    if (sourceStillPresent) {
      throw new RecoveryError('SOURCE_ROOT_STILL_PRESENT', {
        status: 'error',
        exitCode: 1,
        stage: 'cleanup',
      });
    }
    ctx.partial['originalRootUnavailable'] = true;

    const restored = await restoreCheckpointIntoFreshTarget({
      checkpointDir: checkpointResult.checkpointDir,
      targetConnection,
      targetEvidenceDir: simTargetEvidenceDir,
      pgRestore: { program: ctx.tools.restore.program, version: ctx.tools.restore.version },
    });
    restoredDb = createDb(target.url);
    const restoredClock = new (await import('../src/domain/daily-simulation.js')).SimulationClock(
      RECOVERY_EVALUATED_AT,
    );
    const restoredServices = createSimulationServices({
      targetUrl: target.url,
      db: restoredDb,
      evidenceDir: simTargetEvidenceDir,
      config: scenario.config,
      clock: restoredClock,
    });
    const targetSnapshot = await captureSemanticSnapshot(restoredDb, {
      config: scenario.config,
      asOf: RECOVERY_EVALUATED_AT,
      range: RECOVERY_INTERVAL,
    });
    const comparison = compareSemanticSnapshots(sourceSnapshot, targetSnapshot);
    if (!comparison.ok) {
      throw new RecoveryError('SEMANTIC_MISMATCH', {
        status: 'error',
        exitCode: 1,
        stage: 'compare',
        info: { failedChecks: Object.entries(comparison.checks).filter(([, ok]) => !ok).map(([name]) => name) },
      });
    }
    const closure = await verifyRestoredEvidenceClosure({
      manifest: restored.manifest,
      db: restoredDb,
      evidenceDir: simTargetEvidenceDir,
    });
    if (!closure.ok) {
      throw new RecoveryError('RESTORED_EVIDENCE_CLOSURE_FAILED', {
        status: 'error',
        exitCode: 1,
        stage: 'evidence',
      });
    }
    ctx.partial['verifiedBodies'] = closure.verifiedBodies;

    const migrated = await migrateToLatest(restoredDb, path.resolve('db/migrations'));
    if (migrated.length !== 0) {
      throw new RecoveryError('TARGET_MIGRATION_NOT_NOOP', {
        status: 'error',
        exitCode: 1,
        stage: 'migrate-noop',
        info: { applied: migrated },
      });
    }
    const afterMigrateSnapshot = await captureSemanticSnapshot(restoredDb, {
      config: scenario.config,
      asOf: RECOVERY_EVALUATED_AT,
      range: RECOVERY_INTERVAL,
    });
    const migrateComparison = compareSemanticSnapshots(targetSnapshot, afterMigrateSnapshot);
    if (!migrateComparison.ok) {
      throw new RecoveryError('TARGET_MIGRATION_CHANGED_STATE', {
        status: 'error',
        exitCode: 1,
        stage: 'migrate-noop',
      });
    }

    const d3Citilink = state.d3Citilink;
    const interpretationId = d3Citilink.interpretationId;
    const publicationId = d3Citilink.publicationId;
    if (!interpretationId || !publicationId) {
      throw new RecoveryError('REHEARSAL_D3_MISSING', {
        status: 'error',
        exitCode: 1,
        stage: 'negative-evidence',
      });
    }
    const bodyRef = await findD3Body(restoredDb, interpretationId);
    const bodyBytes = await readVerifiedEvidence(
      simTargetEvidenceDir,
      bodyRef.storageKey,
      bodyRef.bodyHash,
      bodyRef.sizeBytes,
    );
    const retainedBytes = Buffer.from(bodyBytes);
    const restoredBodyPath = path.join(simTargetEvidenceDir, bodyRef.storageKey);
    archiveEvidenceDir = path.join(checkpointResult.checkpointDir, 'evidence');
    const hiddenArchiveDir = path.join(checkpointResult.checkpointDir, '.rehearsal-evidence-hidden');
    await rename(archiveEvidenceDir, hiddenArchiveDir);
    archiveHidden = true;
    let missingCode = '';
    let corruptCode = '';
    try {
      const beforeNeg = await captureSemanticSnapshot(restoredDb, {
        config: scenario.config,
        asOf: RECOVERY_EVALUATED_AT,
        range: RECOVERY_INTERVAL,
      });
      await rm(restoredBodyPath);
      try {
        await restoredServices.replay(interpretationId, publicationId);
        throw new RecoveryError('MISSING_EVIDENCE_ACCEPTED', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
        });
      } catch (error) {
        if (error instanceof RecoveryError) throw error;
        if (error instanceof DailyError) missingCode = error.code;
        else throw error;
      }
      if (missingCode !== 'EVIDENCE_MISSING') {
        throw new RecoveryError('MISSING_EVIDENCE_WRONG_REFUSAL', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
          info: { code: missingCode },
        });
      }
      const afterMissing = await captureSemanticSnapshot(restoredDb, {
        config: scenario.config,
        asOf: RECOVERY_EVALUATED_AT,
        range: RECOVERY_INTERVAL,
      });
      if (!compareSemanticSnapshots(beforeNeg, afterMissing).ok) {
        throw new RecoveryError('MISSING_EVIDENCE_MUTATED_STATE', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
        });
      }
      await writeBytesPrivate(restoredBodyPath, retainedBytes);

      const tampered = Buffer.from(retainedBytes);
      tampered[0] = tampered[0]! ^ 0xff;
      await writeFile(restoredBodyPath, tampered, { mode: 0o600 });
      await chmod(restoredBodyPath, 0o600);
      try {
        await restoredServices.replay(interpretationId, publicationId);
        throw new RecoveryError('CORRUPT_EVIDENCE_ACCEPTED', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
        });
      } catch (error) {
        if (error instanceof RecoveryError) throw error;
        if (error instanceof DailyError) corruptCode = error.code;
        else throw error;
      }
      if (corruptCode !== 'EVIDENCE_CORRUPT') {
        throw new RecoveryError('CORRUPT_EVIDENCE_WRONG_REFUSAL', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
          info: { code: corruptCode },
        });
      }
      const afterCorrupt = await captureSemanticSnapshot(restoredDb, {
        config: scenario.config,
        asOf: RECOVERY_EVALUATED_AT,
        range: RECOVERY_INTERVAL,
      });
      if (!compareSemanticSnapshots(beforeNeg, afterCorrupt).ok) {
        throw new RecoveryError('CORRUPT_EVIDENCE_MUTATED_STATE', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
        });
      }
      await rm(restoredBodyPath, { force: true });
      await writeBytesPrivate(restoredBodyPath, retainedBytes);
      const reRead = await readVerifiedEvidence(
        simTargetEvidenceDir,
        bodyRef.storageKey,
        bodyRef.bodyHash,
        bodyRef.sizeBytes,
      );
      if (createHash('sha256').update(reRead).digest('hex') !== bodyRef.bodyHash) {
        throw new RecoveryError('RESTORED_EVIDENCE_READ_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'negative-evidence',
        });
      }
      ctx.partial['missingBodyFailure'] = missingCode;
      ctx.partial['corruptBodyFailure'] = corruptCode;

      const countsBeforeReplay = await readAppendCounts(restoredDb);
      const activeBeforeReplay = await activePublicationFor(restoredDb, interpretationId);
      const replay = await restoredServices.replay(interpretationId, publicationId);
      if (
        replay.status !== 'published' ||
        !replay.interpretationId ||
        !replay.publicationId ||
        replay.publicationId === activeBeforeReplay.id ||
        replay.supersededPublicationId !== activeBeforeReplay.id
      ) {
        throw new RecoveryError('RESTORED_REPLAY_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'replay',
        });
      }
      const countsAfterReplay = await readAppendCounts(restoredDb);
      if (
        countsAfterReplay.runs !== countsBeforeReplay.runs ||
        countsAfterReplay.captures !== countsBeforeReplay.captures ||
        countsAfterReplay.reservations !== countsBeforeReplay.reservations ||
        countsAfterReplay.outcomes !== countsBeforeReplay.outcomes
      ) {
        throw new RecoveryError('RESTORED_REPLAY_CHANGED_ACQUISITION', {
          status: 'error',
          exitCode: 1,
          stage: 'replay',
        });
      }
      const replayFacts = await readReplayVerification(restoredDb, {
        predecessorPublicationId: activeBeforeReplay.id,
        replayInterpretationId: replay.interpretationId,
        replayPublicationId: replay.publicationId,
        expectedRunId: activeBeforeReplay.run_id,
      });
      if (!replayFacts.runMatches) {
        throw new RecoveryError('RESTORED_REPLAY_CHANGED_RUN', {
          status: 'error',
          exitCode: 1,
          stage: 'replay',
        });
      }
      if (!replayFacts.captureLinkMatches) {
        throw new RecoveryError('RESTORED_REPLAY_LINK_MISMATCH', {
          status: 'error',
          exitCode: 1,
          stage: 'replay',
        });
      }
      if (!replayFacts.predecessorSuperseded || !replayFacts.soleActivePublicationMatches) {
        throw new RecoveryError('RESTORED_REPLAY_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'replay',
        });
      }
      ctx.partial['restoredReplay'] = true;

      // New D4 slot through ordinary simulation collection.
      restoredClock.set(RECOVERY_D4_OPEN_AT);
      const d4Calls: string[] = [];
      const beforeD4 = await readAppendCounts(restoredDb);
      const d4Result = await restoredServices.collect(async (input) => {
        d4Calls.push(input.request.key);
        const { fixturePageBytes } = await import('../tests/helpers/scenario.ts');
        const bytes = await fixturePageBytes(input.request.productId);
        if (d4Calls.length === 1) {
          const variant = Buffer.concat([
            Buffer.from(bytes),
            Buffer.from('\n<!-- recovery rehearsal new D4 body variant -->\n'),
          ]);
          return responseBytes(input, variant);
        }
        return responseBytes(input, bytes);
      });
      const expectedD4Sources = Object.keys(scenario.reviewed.config.sources).sort();
      if (!matchesExpectedSourceSet(d4Result.results, expectedD4Sources)) {
        throw new RecoveryError('D4_SOURCE_SET_MISMATCH', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      for (const row of d4Result.results) {
        if (row.status === 'review_required' && row.interpretationId) {
          const approved = await restoredServices.approve(row.interpretationId);
          if (approved.status !== 'published') {
            throw new RecoveryError('D4_APPROVAL_FAILED', {
              status: 'error',
              exitCode: 1,
              stage: 'new-slot',
            });
          }
        } else if (row.status !== 'published') {
          throw new RecoveryError('D4_NOT_PUBLISHED', {
            status: 'error',
            exitCode: 1,
            stage: 'new-slot',
            info: { status: row.status, reasonCode: row.reasonCode },
          });
        }
      }
      const afterD4 = await readAppendCounts(restoredDb);
      if (
        BigInt(afterD4.runs) <= BigInt(beforeD4.runs) ||
        BigInt(afterD4.publications) <= BigInt(beforeD4.publications) ||
        BigInt(afterD4.captures) <= BigInt(beforeD4.captures) ||
        BigInt(afterD4.blobs) <= BigInt(beforeD4.blobs)
      ) {
        throw new RecoveryError('D4_DID_NOT_APPEND', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      const d4Slots = await sql<{ source_key: string; count: string }>`
        select src.key as source_key, count(*)::text as count
        from publication p
        join interpretation i on i.id = p.interpretation_id
        join run r on r.id = i.run_id
        join scope sc on sc.id = r.scope_id
        join source src on src.id = sc.source_id
        where r.local_date = ${RECOVERY_DATES.d4}::date and p.superseded_at is null
        group by src.key
        order by src.key
      `.execute(restoredDb);
      const activeD4Rows = d4Slots.rows;
      if (
        activeD4Rows.length !== expectedD4Sources.length ||
        expectedD4Sources.some(
          (sourceKey, index) =>
            activeD4Rows[index]?.source_key !== sourceKey || activeD4Rows[index]?.count !== '1',
        )
      ) {
        throw new RecoveryError('D4_SLOT_NOT_PUBLISHED', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      const seqAfter = await readIdentitySequenceState(restoredDb);
      const seqSafetyAfter = assertIdentitySequenceSafety(seqAfter);
      if (!seqSafetyAfter.ok) {
        throw new RecoveryError('POST_APPEND_SEQUENCE_UNSAFE', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      const callsBeforeRepeat = d4Calls.length;
      const repeat = await restoredServices.collect(async (input) => {
        const { fixturePageBytes } = await import('../tests/helpers/scenario.ts');
        d4Calls.push(input.request.key);
        return responseBytes(input, await fixturePageBytes(input.request.productId));
      });
      if (
        !matchesExpectedSourceSet(repeat.results, expectedD4Sources) ||
        d4Calls.length !== callsBeforeRepeat ||
        !repeat.results.every((row) => row.status === 'already_published')
      ) {
        throw new RecoveryError('D4_REPEAT_NOT_NOOP', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      const afterRepeat = await readAppendCounts(restoredDb);
      if (!sameAppendCounts(afterRepeat, afterD4)) {
        throw new RecoveryError('D4_REPEAT_CHANGED_STATE', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      const finalCoverage = await restoredServices.report(RECOVERY_EVALUATED_AT, RECOVERY_INTERVAL);
      const historicalSlotsBefore = historicalClosedSlotAccounting(sourceSnapshot.coverage);
      const historicalSlotsAfter = historicalClosedSlotAccounting(finalCoverage);
      if (
        finalCoverage.selected.expectedClosedSlots !== 8 ||
        JSON.stringify(historicalSlotsAfter) !== JSON.stringify(historicalSlotsBefore)
      ) {
        throw new RecoveryError('POST_APPEND_CALENDAR_CHANGED', {
          status: 'error',
          exitCode: 1,
          stage: 'new-slot',
        });
      }
      ctx.partial['newSlot'] = true;
      ctx.partial['repeatNoWork'] = true;
      return {
        interval: { from: RECOVERY_INTERVAL.from, to: RECOVERY_INTERVAL.to },
        evaluatedAt: RECOVERY_EVALUATED_AT,
        calendar,
        dumpBytes: cpSummary.dumpBytes,
        authorizedBodies: cpSummary.backedUpHashes,
        verifiedBodies: closure.verifiedBodies,
        comparisons: { ...comparison.checks },
        originalRootUnavailable: true,
        missingBodyFailure: missingCode,
        corruptBodyFailure: corruptCode,
        restoredReplay: true,
        newSlot: true,
        repeatNoWork: true,
      };
    } finally {
      if (archiveHidden) {
        await rename(hiddenArchiveDir, archiveEvidenceDir).catch(() => {});
      }
    }
  } finally {
    if (restoredDb) await closeDb(restoredDb).catch(() => {});
    if (!scenarioCleaned) await scenario.cleanup().catch(() => {});
  }
}

async function runLiveLeg(ctx: RehearsalContext): Promise<Record<string, unknown>> {
  const source = await createFixtureDatabase();
  ctx.targets.push(source);
  const target = await createFixtureDatabase();
  ctx.targets.push(target);
  const sourceRoot = path.join(ctx.parentDir, 'live-source-evidence');
  const backupDir = path.join(ctx.parentDir, 'live-backup');
  const targetRoot = path.join(ctx.parentDir, 'live-target-evidence');
  const wrongRoot = path.join(ctx.parentDir, 'live-wrong-root');
  await ensurePrivateDir(sourceRoot);
  await ensurePrivateDir(backupDir);
  let sourceDb: ReturnType<typeof createDb> | null = null;
  let sourceStopped = false;
  let targetStopped = false;
  try {
    const reviewed = await loadReviewedConfigSnapshot();
    const config = await loadMarketConfig('ru-moscow');
    sourceDb = createDb(source.url);
    await migrateToLatest(sourceDb, path.resolve('db/migrations'));
    const opened = await import('../src/domain/writer-session.js').then(({ runWithWriterSession }) =>
      runWithWriterSession(source.url, { requireSchema: true, verifyClock: true, queryTimeoutMs: null }, async (session) => {
        const dailyCtx: DailyContext = {
          profile: 'live',
          clock: createSessionClock(session),
          config,
          evidenceDir: sourceRoot,
        };
        const provisioned = await provisionReviewedLedger(session, dailyCtx, {
          actor: 'rehearsal',
          reason: 'live binding rehearsal provision',
        });
        const initialized = await initializeLiveEvidenceRoot(session, dailyCtx, {
          actor: 'rehearsal',
          reason: 'live binding rehearsal evidence root',
        });
        return { provisioned, initialized, ledgerId: session.ledgerId };
      }),
    );
    if (opened.busy) {
      throw new RecoveryError('LIVE_LEG_BUSY', { status: 'error', exitCode: 1, stage: 'live-binding' });
    }
    const { initialized } = opened.value;
    await closeDb(sourceDb);
    sourceDb = null;

    const env = safeChildEnvironment({
      databaseUrl: source.url,
      evidenceDir: sourceRoot,
      backupDir,
      ...(ctx.binDir ? { binDir: ctx.binDir } : {}),
    });
    const child = await runNodeScript('scripts/backup.ts', env);
    let childBody: Record<string, unknown> = {};
    try {
      childBody = JSON.parse(child.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '{}') as Record<string, unknown>;
    } catch {
      childBody = {};
    }
    if (child.exitCode !== 0 || childBody.status !== 'completed' || typeof childBody.checkpointId !== 'string') {
      throw new RecoveryError('LIVE_BACKUP_CLI_FAILED', {
        status: 'error',
        exitCode: 1,
        stage: 'live-checkpoint',
        info: { childExitCode: child.exitCode, childCode: childBody.code },
      });
    }
    const checkpointDir = path.join(backupDir, childBody.checkpointId);
    await verifyCheckpoint(checkpointDir);

    const sourceConnection = parseOperationalConnection(source.url);
    const targetConnection = parseOperationalConnection(target.url);
    assertRestoreTargetsDistinct({
      source: sourceConnection,
      target: targetConnection,
      sourceHandle: source,
      targetHandle: target,
      sourceEvidenceRoot: sourceRoot,
      targetEvidenceRoot: targetRoot,
    });
    const targetServer = await readServerIdentity(targetConnection);
    void targetServer;
    await source.stop();
    sourceStopped = true;
    await rm(sourceRoot, { recursive: true, force: true });

    const restored = await restoreCheckpointIntoFreshTarget({
      checkpointDir,
      targetConnection,
      targetEvidenceDir: targetRoot,
      pgRestore: { program: ctx.tools.restore.program, version: ctx.tools.restore.version },
    });
    if (!restored.dotfileRestored) {
      throw new RecoveryError('LIVE_DOTFILE_NOT_RESTORED', {
        status: 'error',
        exitCode: 1,
        stage: 'live-binding',
      });
    }
    const openedRestored = await import('../src/domain/writer-session.js').then(({ runWithWriterSession }) =>
      runWithWriterSession(
        target.url,
        { requireSchema: true, expectedProfile: 'live', verifyClock: true, queryTimeoutMs: null },
        async (session) => {
          const dailyCtx: DailyContext = {
            profile: 'live',
            clock: createSessionClock(session),
            config,
            evidenceDir: targetRoot,
          };
          const verified = await verifyLiveEvidenceRoot(session, dailyCtx, {
            probe: false,
            requireReferencedBody: false,
          });
          const decision = await sql<{ detail: Record<string, unknown> }>`
            select detail from ledger_decision where action = 'evidence_init'
          `.execute(session.db);
          return {
            ledgerId: session.ledgerId,
            storeId: verified.manifest.storeId,
            detail: decision.rows[0]?.detail ?? {},
          };
        },
      ),
    );
    if (openedRestored.busy) {
      throw new RecoveryError('LIVE_LEG_BUSY', { status: 'error', exitCode: 1, stage: 'live-binding' });
    }
    const restoredIdentity =
      openedRestored.value.ledgerId === initialized.ledgerId &&
      openedRestored.value.storeId === initialized.storeId &&
      openedRestored.value.detail.ledgerId === initialized.ledgerId &&
      openedRestored.value.detail.storeId === initialized.storeId;
    if (!restoredIdentity) {
      throw new RecoveryError('LIVE_IDENTITY_MISMATCH', {
        status: 'error',
        exitCode: 1,
        stage: 'live-binding',
      });
    }
    await ensurePrivateDir(wrongRoot);
    await writeFile(
      path.join(wrongRoot, '.ledger-evidence.json'),
      `${JSON.stringify({
        format: 1,
        ledgerId: initialized.ledgerId,
        storeId: '00000000-0000-4000-8000-000000000000',
        hash: 'sha256',
        layout: 'flat-v1',
      })}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    let wrongRootRefused = false;
    try {
      await import('../src/domain/writer-session.js').then(({ runWithWriterSession }) =>
        runWithWriterSession(
          target.url,
          { requireSchema: true, expectedProfile: 'live', verifyClock: true, queryTimeoutMs: null },
          async (session) => {
            const dailyCtx: DailyContext = {
              profile: 'live',
              clock: createSessionClock(session),
              config,
              evidenceDir: wrongRoot,
            };
            await verifyLiveEvidenceRoot(session, dailyCtx, { probe: false, requireReferencedBody: false });
          },
        ),
      );
    } catch (error) {
      if (error instanceof DailyError && error.code === 'EVIDENCE_ROOT_MISMATCH') wrongRootRefused = true;
    }
    if (!wrongRootRefused) {
      throw new RecoveryError('WRONG_ROOT_NOT_REFUSED', {
        status: 'error',
        exitCode: 1,
        stage: 'live-binding',
      });
    }
    await target.stop();
    targetStopped = true;
    return {
      restoredIdentity,
      wrongRootRefused,
      distinction: 'live binding round trip, no live store bytes',
    };
  } finally {
    if (sourceDb) await closeDb(sourceDb).catch(() => {});
    if (!sourceStopped) await source.stop().catch(() => {});
    if (!targetStopped) await target.stop().catch(() => {});
  }
}

async function main(): Promise<void> {
  if (process.argv.slice(2).length > 0) {
    emit({ status: 'refused', code: 'INVALID_USAGE' });
    process.exitCode = 4;
    return;
  }
  process.umask(0o077);
  const startedWall = Date.now();
  const binDirRaw = process.env.GPU_LEDGER_PG_BIN;
  const binDir = typeof binDirRaw === 'string' && binDirRaw.trim().length > 0 ? binDirRaw.trim() : undefined;
  const [dumpInspection, restoreInspection] = await Promise.all([
    inspectPgTool('pg_dump', { binDir }),
    inspectPgTool('pg_restore', { binDir }),
  ]);
  const unavailable: Array<Record<string, unknown>> = [];
  const checkTool = (name: 'pg_dump' | 'pg_restore', inspection: Awaited<ReturnType<typeof inspectPgTool>>) => {
    if (!inspection.ok || !inspection.info) {
      unavailable.push({
        name,
        reason: inspection.reason ?? 'unavailable',
        ...(inspection.errorCode ? { errorCode: inspection.errorCode } : {}),
      });
      return;
    }
    if (inspection.info.major !== REQUIRED_MAJOR) {
      unavailable.push({ name, reason: 'incompatible_major', observedMajor: inspection.info.major });
    }
  };
  checkTool('pg_dump', dumpInspection);
  checkTool('pg_restore', restoreInspection);
  const dumpMajor = dumpInspection.ok ? dumpInspection.info?.major ?? null : null;
  const restoreMajor = restoreInspection.ok ? restoreInspection.info?.major ?? null : null;
  if (
    unavailable.length > 0 ||
    !dumpInspection.ok ||
    !restoreInspection.ok ||
    !dumpInspection.info ||
    !restoreInspection.info
  ) {
    emit({
      status: 'blocked',
      code: 'PG_CLIENTS_UNAVAILABLE',
      result: 'restore not rehearsed',
      requiredMajor: REQUIRED_MAJOR,
      unavailable,
      observed: { dumpMajor, restoreMajor },
      command: 'npm run restore:rehearse',
    });
    process.exitCode = 4;
    return;
  }

  const parentDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-restore-rehearsal-'));
  await chmod(parentDir, 0o700);
  const ctx: RehearsalContext = {
    tools: { dump: dumpInspection.info, restore: restoreInspection.info },
    ...(binDir ? { binDir } : {}),
    parentDir,
    targets: [],
    partial: {},
  };
  let terminal: Record<string, unknown>;
  let terminalExitCode: number;
  try {
    const simulation = await runSimulationLeg(ctx);
    ctx.partial['simulation'] = simulation;
    const liveBinding = await runLiveLeg(ctx);
    terminal = {
      status: 'passed',
      result: 'restore rehearsed',
      tools: ctx.partial['tools'],
      simulation,
      liveBinding,
    };
    terminalExitCode = 0;
  } catch (error) {
    const safe: Record<string, unknown> = {
      status: 'failed',
      result: 'restore rehearsal failed',
      ...ctx.partial,
    };
    if (error instanceof RecoveryError) {
      safe['code'] = error.code;
      safe['stage'] = error.stage;
      if (error.info && Object.keys(error.info).length > 0) {
        const info: Record<string, unknown> = {};
        for (const key of ['errorCode', 'childExitCode', 'childSignal', 'failedChecks', 'calendar', 'code', 'status', 'reasonCode', 'applied']) {
          if (error.info[key] !== undefined) info[key] = error.info[key];
        }
        if (Object.keys(info).length > 0) safe['details'] = info;
      }
    } else if (error instanceof DailyError) {
      safe['code'] = error.code;
      safe['stage'] = 'daily';
    } else {
      safe['code'] = 'INTERNAL_ERROR';
    }
    terminal = safe;
    terminalExitCode = 1;
  }
  const cleanupFailures: string[] = [];
  for (const target of ctx.targets.reverse()) {
    try {
      await target.stop();
    } catch {
      cleanupFailures.push('TARGET_STOP_FAILED');
    }
  }
  try {
    await rm(parentDir, { recursive: true, force: true });
  } catch {
    cleanupFailures.push('TEMP_DIR_REMOVE_FAILED');
  }
  terminal['cleanup'] = cleanupFailures.length > 0 ? { ok: false, failures: cleanupFailures } : { ok: true };
  terminal['elapsedMs'] = Date.now() - startedWall;
  emit(terminal);
  process.exitCode = terminalExitCode;
}

try {
  await main();
} catch (error) {
  if (error instanceof RecoveryError) {
    emit({
      status: error.status,
      code: error.code,
      stage: error.stage,
      result: 'restore not rehearsed',
      ...(error.code === 'PG_BIN_INVALID' ? { requiredMajor: REQUIRED_MAJOR } : {}),
    });
    process.exitCode = error.exitCode;
  } else if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'PG_BIN_INVALID') {
    emit({ status: 'refused', code: 'PG_BIN_INVALID', result: 'restore not rehearsed', requiredMajor: REQUIRED_MAJOR });
    process.exitCode = 4;
  } else {
    emit({ status: 'error', code: 'INTERNAL_ERROR' });
    process.exitCode = 1;
  }
}
