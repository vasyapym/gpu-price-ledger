import path from 'node:path';
import { createSessionClock, type DailyContext } from '../src/domain/daily-clock.js';
import { DailyError } from '../src/domain/errors.js';
import { ClockSkewError, SessionError, runWithWriterSession } from '../src/domain/writer-session.js';
import { createOperationalDatabase } from './lib/embedded-db.js';
import {
  assertV2Deployment,
  resolveReviewedDeploymentSelector,
} from '../src/domain/reviewed-config.js';
import { inspectPgTool, parseOperationalConnection, connectionToUrl, RecoveryError } from './lib/pg-tools.js';
import {
  assertBackupRoots,
  checkpoint,
  loadMarketConfigSnapshot,
} from './lib/logical-backup.js';
import type { MarketConfig } from '../src/domain/market-config.js';

function emit(value: unknown): void {
  console.log(JSON.stringify(value));
}

function safeInfoFields(error: { info?: Record<string, unknown>; reconciledAttempts?: unknown; newOriginStops?: unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (error.info) {
    for (const key of ['errorCode', 'childExitCode', 'childSignal', 'dumpMajor', 'serverMajor']) {
      if (error.info[key] !== undefined) out[key] = error.info[key];
    }
  }
  if (typeof error.reconciledAttempts === 'number') out['reconciledAttempts'] = error.reconciledAttempts;
  if (typeof error.newOriginStops === 'number') out['newOriginStops'] = error.newOriginStops;
  return out;
}

async function main(): Promise<void> {
  if (process.argv.slice(2).length > 0) {
    emit({ status: 'refused', code: 'INVALID_USAGE' });
    process.exitCode = 4;
    return;
  }
  process.umask(0o077);
  const rawUrl = process.env.DATABASE_URL;
  const rawEvidenceDir = process.env.GPU_LEDGER_EVIDENCE_DIR;
  const rawBackupDir = process.env.GPU_LEDGER_BACKUP_DIR;
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    emit({ status: 'refused', code: 'DATABASE_URL_REQUIRED' });
    process.exitCode = 4;
    return;
  }
  if (typeof rawEvidenceDir !== 'string' || rawEvidenceDir.trim().length === 0) {
    emit({ status: 'refused', code: 'EVIDENCE_DIR_REQUIRED' });
    process.exitCode = 4;
    return;
  }
  if (typeof rawBackupDir !== 'string' || rawBackupDir.trim().length === 0) {
    emit({ status: 'refused', code: 'BACKUP_DIR_REQUIRED' });
    process.exitCode = 4;
    return;
  }
  const binDirRaw = process.env.GPU_LEDGER_PG_BIN;
  const binDir = typeof binDirRaw === 'string' && binDirRaw.trim().length > 0 ? binDirRaw.trim() : undefined;

  const connection = parseOperationalConnection(rawUrl);
  const target = createOperationalDatabase(connectionToUrl(connection));
  const { evidenceRoot, backupRoot } = await assertBackupRoots(
    path.resolve('.'),
    rawEvidenceDir,
    rawBackupDir,
  );
  const selection = resolveReviewedDeploymentSelector({
    market: process.env.GPU_LEDGER_MARKET,
    deployment: process.env.GPU_LEDGER_DEPLOYMENT,
  });
  assertV2Deployment(selection.deploymentKey);
  const reviewed = await loadMarketConfigSnapshot(path.resolve('.'), {
    marketKey: selection.marketKey,
  });
  const marketConfig: MarketConfig = reviewed.config;
  const pgDumpInspection = await inspectPgTool('pg_dump', { binDir });
  if (!pgDumpInspection.ok || !pgDumpInspection.info) {
    emit({
      status: 'refused',
      code: 'PG_DUMP_UNAVAILABLE',
      tool: 'pg_dump',
      ...(pgDumpInspection.reason ? { reason: pgDumpInspection.reason } : {}),
      ...(pgDumpInspection.observedMajor !== undefined ? { observedMajor: pgDumpInspection.observedMajor } : {}),
    });
    process.exitCode = 4;
    return;
  }

  const opened = await runWithWriterSession(
    target.url,
    { requireSchema: true, expectedProfile: 'live', verifyClock: true, queryTimeoutMs: null },
    async (session) => {
      const ctx: DailyContext = {
        profile: 'live',
        clock: createSessionClock(session),
        config: marketConfig,
        evidenceDir: evidenceRoot,
      };
      return checkpoint(session, ctx, {
        reviewed,
        evidenceDir: evidenceRoot,
        backupParent: backupRoot,
        connection,
        pgDump: {
          program: pgDumpInspection.info!.program,
          version: pgDumpInspection.info!.version,
          major: pgDumpInspection.info!.major,
        },
      });
    },
  );
  if (opened.busy) {
    emit({ status: 'busy', code: 'BUSY' });
    process.exitCode = 3;
    return;
  }
  emit(opened.value.summary);
  process.exitCode = opened.value.exitCode;
}

try {
  await main();
} catch (error) {
  if (error instanceof SessionError) {
    const extras = safeInfoFields(error as unknown as { reconciledAttempts?: unknown; newOriginStops?: unknown });
    emit({
      status: 'indeterminate',
      code: error.kind === 'owner_lost' ? 'SESSION_LOST' : 'COMMIT_UNKNOWN',
      ...extras,
    });
    process.exitCode = 1;
  } else if (error instanceof ClockSkewError) {
    const extras = safeInfoFields(error as unknown as { reconciledAttempts?: unknown; newOriginStops?: unknown });
    emit({ status: 'refused', code: 'CLOCK_SKEW', ...extras });
    process.exitCode = 4;
  } else if (error instanceof DailyError) {
    emit({
      status: 'refused',
      code: error.code,
      ...safeInfoFields(error as unknown as { reconciledAttempts?: unknown; newOriginStops?: unknown }),
    });
    process.exitCode = error.code === 'BUSY' ? 3 : 4;
  } else if (error instanceof RecoveryError) {
    emit({
      status: error.status,
      code: error.code,
      stage: error.stage,
      ...safeInfoFields(error as unknown as { info?: Record<string, unknown>; reconciledAttempts?: unknown; newOriginStops?: unknown }),
    });
    process.exitCode = error.exitCode;
  } else if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    const extras = safeInfoFields(error as unknown as { reconciledAttempts?: unknown; newOriginStops?: unknown });
    emit({ status: 'error', code: 'DATABASE_FAILURE', ...extras });
    process.exitCode = 1;
  } else {
    const extras = safeInfoFields(error as unknown as { reconciledAttempts?: unknown; newOriginStops?: unknown });
    emit({ status: 'error', code: 'INTERNAL_ERROR', ...extras });
    process.exitCode = 1;
  }
}
