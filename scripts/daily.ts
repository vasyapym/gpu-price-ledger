import path from 'node:path';
import { access } from 'node:fs/promises';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.js';
import { DailyError } from '../src/domain/errors.js';
import {
  createSessionClock,
  type DailyContext,
  type DailyWaitNotice,
} from '../src/domain/daily-clock.js';
import {
  addDaysIso,
  assertBoundedRange,
  buildProposedPreview,
  currentLocalDateForTimezone,
  daysBetweenIso,
  getDailyStatus,
  listExpectedSlots,
  parseIsoDateStrict,
} from '../src/domain/daily-calendar.js';
import {
  clearOrigin,
  disableSourceStandalone,
  enableSource,
  endEnrollment,
  enrollSources,
  provisionReviewedLedger,
  requireNonBlank,
} from '../src/domain/daily-ledger.js';
import { inspectInterpretation, reviewInterpretation } from '../src/domain/daily-review.js';
import { collectDailyCurrentDay, collectExitCode, retryFailedDailyRun } from '../src/domain/daily-collect.js';
import { initializeLiveEvidenceRoot } from '../src/domain/live-evidence.js';
import { inspectCaptureById, storageReport } from '../src/domain/live-operations.js';
import { createLiveAcquisition } from '../src/domain/native-acquisition.js';
import { createInitialDatabaseProfileGuard, getLedgerIdentity } from '../src/domain/profile-guard.js';
import { createReadContext } from '../src/domain/read-context.js';
import { ReadError } from '../src/domain/read-errors.js';
import {
  getOperationCoverage,
  LIVE_READ_PROFILE,
  renderOperationBrief,
} from '../src/domain/operation-coverage.js';
import {
  LIVE_WORKER_IMPLEMENTED,
  loadMarketConfig,
  resolveMarketKey,
  type MarketConfig,
} from '../src/domain/market-config.js';
import {
  MARKETS,
  marketDatabaseUrl,
  marketDatabaseUrlsFromEnv,
  marketFor,
  type MarketKey,
} from '../src/markets.js';
import { admitSourceTx } from '../src/domain/source-release.js';
import { needsAttention, tick, type MarketLedger } from '../src/domain/tick.js';
import {
  ClockSkewError,
  SessionError,
  runWithWriterSession,
  type WriterSession,
  type WriterSessionEvent,
} from '../src/domain/writer-session.js';
import { createOperationalDatabase } from './lib/embedded-db.js';
import { withHostLock } from './lib/host-lock.js';
import { syncPublishedPortfolioSheetAfterPublication } from './lib/public-sheet-sync.js';

function fail(code: string, message: string): never {
  throw new DailyError(code, message);
}

let selectedMarket: MarketKey | null = null;

/** Composition-root market selection: GPU_LEDGER_MARKET with the Moscow default. */
function selectedOperationalMarketKey(): MarketKey {
  if (selectedMarket === null) {
    try {
      selectedMarket = resolveMarketKey(process.env.GPU_LEDGER_MARKET);
    } catch (error) {
      fail('CONFIG_DRIFT', error instanceof Error ? error.message : 'invalid reviewed market selector');
    }
  }
  return selectedMarket;
}

async function loadOperationalConfig(): Promise<MarketConfig> {
  return loadMarketConfig(selectedOperationalMarketKey());
}

function parseOptions(
  args: string[],
  allowed: readonly string[],
  required: readonly string[] = [],
  flagNames: readonly string[] = [],
): Record<string, string> {
  const allowedSet = new Set(allowed);
  const flagSet = new Set(flagNames);
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('--') || token === '--') fail('INVALID_USAGE', `unexpected positional argument: ${token}`);
    const name = token.slice(2);
    if (!allowedSet.has(name)) fail('INVALID_USAGE', `unknown option: --${name}`);
    if (flagSet.has(name)) {
      if (name in options) fail('INVALID_USAGE', `duplicate option: --${name}`);
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) fail('INVALID_USAGE', `--${name} is a naked boolean flag`);
      options[name] = 'true';
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) fail('INVALID_USAGE', `missing value for --${name}`);
    if (name in options) fail('INVALID_USAGE', `duplicate option: --${name}`);
    options[name] = value;
    index += 1;
  }
  for (const name of required) {
    if (options[name] === undefined) fail('INVALID_USAGE', `missing required option: --${name}`);
  }
  return options;
}

function requireDatabaseUrl(): string {
  const market = marketFor(selectedOperationalMarketKey());
  const url = marketDatabaseUrl(market.key);
  if (typeof url !== 'string' || url.trim().length === 0) {
    fail('ENV_REQUIRED', `${market.databaseEnv} (or DATABASE_URL) is required for operational commands`);
  }
  try {
    return createOperationalDatabase(url).url;
  } catch (error) {
    fail('ENV_REQUIRED', error instanceof Error ? error.message : 'invalid DATABASE_URL');
  }
}

function requireEvidenceDir(): string {
  const dir = process.env.GPU_LEDGER_EVIDENCE_DIR;
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    fail('EVIDENCE_DIR_REQUIRED', 'GPU_LEDGER_EVIDENCE_DIR is required for evidence review commands');
  }
  return path.resolve(dir.trim());
}

function sourceKeyOption(value: string | undefined, config: MarketConfig): string | null {
  if (value === undefined) return null;
  if (!config.sources[value]) fail('INVALID_USAGE', `unknown source key: ${value}`);
  return value as string;
}

async function readOperationalDb<T>(fn: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const url = requireDatabaseUrl();
  const target = createOperationalDatabase(url);
  const db = createDb(target.url);
  try {
    return await fn(db);
  } finally {
    await closeDb(db);
    await target.stop();
  }
}

async function requireLiveProfile(
  db: ReturnType<typeof createDb>,
  config?: MarketConfig,
): Promise<{ ledgerId: string }> {
  const identity = await getLedgerIdentity(db);
  if (identity.profile !== 'live') {
    fail('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected 'live'`);
  }
  if (config && identity.provisionDigest !== config.provisionDigest) {
    fail('CONFIG_DRIFT', 'live ledger provision digest differs from reviewed config');
  }
  return { ledgerId: identity.ledgerId };
}

async function dbEvaluationInstant(db: ReturnType<typeof createDb>): Promise<Date> {
  const result = await sql<{ t: Date }>`select date_trunc('milliseconds', clock_timestamp()) as t`.execute(db);
  const row = result.rows[0]?.t;
  if (!(row instanceof Date)) fail('INTERNAL_ERROR', 'could not read DB evaluation instant');
  return new Date(row);
}

async function operatorSourceSummary(
  db: ReturnType<typeof createDb>,
  config: MarketConfig,
) {
  const rows: Array<Record<string, unknown>> = [];
  for (const key of Object.keys(config.sources) as string[]) {
    const source = await db
      .selectFrom('source')
      .select(['id', 'key', 'enabled'])
      .where('key', '=', key)
      .executeTakeFirst();
    if (!source) {
      rows.push({ sourceKey: key, configured: false });
      continue;
    }
    const latestDisable = await db
      .selectFrom('ledger_decision')
      .select(['id', 'decided_at'])
      .where('source_id', '=', source.id)
      .where('action', '=', 'disable')
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const latestEnable = await db
      .selectFrom('ledger_decision')
      .select(['id', 'decided_at'])
      .where('source_id', '=', source.id)
      .where('action', '=', 'enable')
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const origin = new URL(config.sources[key]!.homepage).origin;
    const safety = await sql<{
      blocked_at: Date | null;
      block_reason: string | null;
      next_allowed_at_text: string | null;
    }>`
      select
        case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at,
        block_reason,
        case when next_allowed_at = '-infinity'::timestamptz then null
             else to_char(next_allowed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end as next_allowed_at_text
      from origin_safety where origin = ${origin}
    `.execute(db);
    const safetyRow = safety.rows[0];
    const blockedAt = safetyRow?.blocked_at ? new Date(safetyRow.blocked_at).toISOString() : null;
    const baseline = await sql<{ present: boolean }>`
      select exists(
        select 1 from publication p
        join interpretation i on i.id = p.interpretation_id
        join run r on r.id = i.run_id
        join scope s on s.id = p.scope_id
        where s.source_id = ${source.id}::bigint
          and r.acquisition_origin = 'live_http'
          and i.state = 'accepted'
          and p.superseded_at is null
      ) as present
    `.execute(db);
    rows.push({
      sourceKey: key,
      configured: true,
      enabled: source.enabled,
      origin,
      latestDisableDecisionId: latestDisable?.id ?? null,
      latestEnableDecisionId: latestEnable?.id ?? null,
      blockedAt,
      blockedAtToken: blockedAt,
      blockReason: safetyRow?.block_reason ?? null,
      nextAllowedAt: safetyRow?.next_allowed_at_text ?? null,
      liveWorkerImplemented: LIVE_WORKER_IMPLEMENTED,
      transportImplemented: true,
      reviewedRegionRuleAvailable: true,
      approvedLiveBaselinePresent: baseline.rows[0]?.present === true,
    });
  }
  return rows;
}

interface ForegroundReporter {
  onSessionEvent(event: WriterSessionEvent): void;
  onCollecting(sourceKey: string): void;
  onWait(notice: DailyWaitNotice): void;
}

function formatWaitDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function createForegroundReporter(config: MarketConfig): ForegroundReporter {
  const write = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const timeZone = config.market.tz;
  const zoneLabel = timeZone === 'Europe/Moscow' ? 'MSK' : timeZone;
  const formatClock = (date: Date): string =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
  return {
    onSessionEvent(event) {
      switch (event.kind) {
        case 'connecting':
          write('Connecting to PostgreSQL...');
          break;
        case 'connect_retry':
          write(`PostgreSQL connection retry (attempt ${event.attempt} of ${event.attempts})...`);
          break;
        case 'checking_ledger':
          write('Checking ledger and writer ownership...');
          break;
        case 'finishing':
          write('Finishing...');
          break;
      }
    },
    onCollecting(sourceKey) {
      write(`Collecting: ${sourceKey}...`);
    },
    onWait(notice) {
      write(
        `Waiting until ${formatClock(notice.resumeAt)} ${zoneLabel} — origin pacing (${formatWaitDuration(notice.durationMs)})`,
      );
    },
  };
}

function withContext(
  session: WriterSession,
  config: MarketConfig,
  evidenceDir?: string,
  reporter?: ForegroundReporter,
): DailyContext {
  return {
    profile: 'live',
    clock: createSessionClock(session),
    config,
    ...(evidenceDir ? { evidenceDir } : {}),
    ...(reporter
      ? {
          onCollecting: (sourceKey: string) => reporter.onCollecting(sourceKey),
          onWait: (notice: DailyWaitNotice) => reporter.onWait(notice),
        }
      : {}),
  };
}

async function commandProvision(options: Record<string, string>) {
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const config = await loadOperationalConfig();
  const url = requireDatabaseUrl();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true },
    async (session) => {
      const ctx = withContext(session, config);
      return provisionReviewedLedger(session, ctx, { actor, reason });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return { exitCode: 0, body: { ...opened.value, command: 'provision', ledgerId: opened.ledgerId, profile: 'live' } };
}

async function commandValidate() {
  const config = await loadOperationalConfig();
  const url = requireDatabaseUrl();
  const result = await readOperationalDb(async (db) => {
    const identity = await getLedgerIdentity(db);
    if (identity.profile !== 'live') fail('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected 'live'`);
    if (!identity.provisionDigest) fail('CONFIG_DRIFT', 'live ledger has no provision digest');
    if (identity.provisionDigest !== config.provisionDigest) {
      fail('CONFIG_DRIFT', 'live ledger provision digest differs from reviewed config');
    }
    await createInitialDatabaseProfileGuard(config).assertOperationalDatabase(db);
    const enrollments = await db
      .selectFrom('daily_enrollment')
      .innerJoin('scope', 'scope.id', 'daily_enrollment.scope_id')
      .innerJoin('source', 'source.id', 'scope.source_id')
      .select([
        'daily_enrollment.id',
        'source.key as sourceKey',
        'daily_enrollment.boundary_digest',
        'daily_enrollment.starts_on',
        'daily_enrollment.ends_before',
      ])
      .execute();
    for (const enrollment of enrollments) {
      const expected = config.boundary(enrollment.sourceKey as string);
      if (enrollment.boundary_digest !== expected.boundaryDigest) {
        fail('CONFIG_DRIFT', `enrollment ${enrollment.id} boundary digest differs from reviewed config`);
      }
    }
    const badManifests = await sql<{ count: number }>`
      select count(*)::int as count
      from run r join daily_enrollment e on e.id = r.enrollment_id
      where r.acquisition_origin = 'live_http'
        and (r.manifest->>'boundaryDigest' is distinct from e.boundary_digest
          or r.manifest->>'adapterBuild' is distinct from e.adapter_build
          or r.manifest->>'rulesVersion' is distinct from e.rules_version
          or r.manifest->>'catalogVersion' is distinct from e.catalog_version)
    `.execute(db);
    if (Number(badManifests.rows[0]?.count ?? 0) > 0) {
      fail('CONFIG_DRIFT', 'live attempt manifest differs from pinned enrollment');
    }
    let evidenceRootChecked = false;
    const evidenceDirEnv = process.env.GPU_LEDGER_EVIDENCE_DIR;
    if (typeof evidenceDirEnv === 'string' && evidenceDirEnv.trim().length > 0) {
      const evidenceDir = path.resolve(evidenceDirEnv.trim());
      try {
        await access(evidenceDir);
      } catch {
        fail('EVIDENCE_DIR_UNAVAILABLE', 'GPU_LEDGER_EVIDENCE_DIR is not accessible');
      }
      evidenceRootChecked = true;
    }
    const evaluatedAt = await dbEvaluationInstant(db);
    const sources = await operatorSourceSummary(db, config);
    return {
      ledgerId: identity.ledgerId,
      ok: true,
      evaluatedAt: evaluatedAt.toISOString(),
      provisionDigest: identity.provisionDigest,
      enrollmentCount: enrollments.length,
      evidenceRootChecked,
      liveWorkerImplemented: LIVE_WORKER_IMPLEMENTED,
      sources,
    };
  });
  return {
    exitCode: 0,
    body: { ...result, command: 'validate', profile: 'live' },
  };
}

async function commandAdmit(options: Record<string, string>) {
  const config = await loadOperationalConfig();
  const sourceKey = sourceKeyOption(options.source, config);
  const keys = sourceKey ? [sourceKey] : Object.keys(config.sources);
  return runSessionCommand(
    options,
    config,
    { expectedProfile: 'live' },
    (session) =>
      session.transaction(async (trx) => {
        const items: Array<Record<string, unknown>> = [];
        for (const key of keys) {
          const admitted = await admitSourceTx(trx, config, key);
          items.push({ sourceKey: key, ...admitted });
        }
        return {
          status: items.some((item) => item.admitted === true) ? 'admitted' : 'already_admitted',
          ledgerId: session.ledgerId,
          items,
        };
      }),
    (value) => ({
      exitCode: 0,
      body: { ...value, command: 'admit', ledgerId: value.ledgerId, profile: 'live' },
    }),
  );
}

async function commandPlan(options: Record<string, string>) {
  const from = parseIsoDateStrict(options.from!, '--from');
  const to = parseIsoDateStrict(options.to!, '--to');
  assertBoundedRange(from, to);
  if (options['proposed-start'] !== undefined) parseIsoDateStrict(options['proposed-start'], '--proposed-start');
  const config = await loadOperationalConfig();
  const sourceKey = sourceKeyOption(options.source, config);
  return readOperationalDb(async (db) => {
    const { ledgerId } = await requireLiveProfile(db, config);
    const asOf = await dbEvaluationInstant(db);
    const slots = await listExpectedSlots(db, { from, to, asOf, sourceKey, marketKey: config.market.key });
    const sourcesSnapshot = await operatorSourceSummary(db, config);
    const unknownRecovery = await sql<{ count: number }>`
      select count(*)::int as count from origin_safety
      where block_reason in ('UNKNOWN_DISPATCH', 'UNKNOWN_DISPATCH_OUTCOME')
    `.execute(db);
    const expected = slots.map((slot) => ({
      enrollmentId: slot.enrollmentId,
      scopeId: slot.scopeId,
      sourceKey: slot.sourceKey,
      localDate: slot.localDate,
      slotKey: slot.slotKey.toISOString(),
      opensAt: slot.opensAt.toISOString(),
      closesAt: slot.closesAt.toISOString(),
      timezone: slot.timezone,
      windowState: slot.windowState,
      enabledNow: slot.enabled,
      acquisitionEligible: slot.enabled && config.boundary(slot.sourceKey as string).boundaryDigest === slot.boundaryDigest,
      acquisitionBlocker: !slot.enabled
        ? 'POLICY_DISABLED'
        : config.boundary(slot.sourceKey as string).boundaryDigest !== slot.boundaryDigest
          ? 'CONFIG_DRIFT'
          : null,
      publicationEligible: slot.enabled,
      publicationBlocker: !slot.enabled ? 'POLICY_DISABLED' : null,
    }));
    const proposedSlots =
      options['proposed-start'] !== undefined
        ? await buildProposedPreview(db, {
            from,
            to,
            proposedStart: options['proposed-start'],
            sourceKeys: sourceKey ? [sourceKey] : Object.keys(config.sources),
          })
        : [];
    return {
      exitCode: 0,
      body: {
        command: 'plan',
        status: 'ok',
        ledgerId,
        profile: 'live',
        evaluatedAt: asOf.toISOString(),
        from,
        to,
        source: sourceKey,
        expectedCount: expected.length,
        expectedSlots: expected,
        proposedSlots,
        sources: sourcesSnapshot,
        liveWorkerImplemented: LIVE_WORKER_IMPLEMENTED,
        sourceCommissioningFactsDerived: true,
        unknownRecoveryPendingCount: Number(unknownRecovery.rows[0]?.count ?? 0),
      },
    };
  });
}

async function commandStatus(options: Record<string, string>): Promise<{
  exitCode: number;
  body: Record<string, unknown>;
  text?: string;
}> {
  const brief = options.brief === 'true';
  const hasFrom = options.from !== undefined;
  const hasTo = options.to !== undefined;
  if (hasFrom !== hasTo) fail('INVALID_USAGE', '--from and --to must be supplied together');
  if (brief && options.source !== undefined) {
    fail('INVALID_USAGE', '--brief does not support --source');
  }
  const config = await loadOperationalConfig();
  const sourceKey = sourceKeyOption(options.source, config);
  if (brief) {
    let requestedRange: { from: string; to: string } | undefined;
    if (hasFrom && hasTo) {
      const from = parseIsoDateStrict(options.from!, '--from');
      const to = parseIsoDateStrict(options.to!, '--to');
      const span = daysBetweenIso(from, to);
      if (span <= 0 || span > 30) {
        fail('INVALID_RANGE', '--brief range must cover 1 to 30 dates with an exclusive end');
      }
      requestedRange = { from, to };
    }
    const text = await readOperationalDb(async (db) => {
      await requireLiveProfile(db, config);
      const asOf = await dbEvaluationInstant(db);
      const report = await getOperationCoverage(db, {
        marketKey: config.market.key,
        context: createReadContext(asOf, 'live'),
        profile: LIVE_READ_PROFILE,
        ...(requestedRange !== undefined ? { requestedRange } : {}),
      });
      return renderOperationBrief(report);
    });
    return { exitCode: 0, body: {}, text };
  }
  return readOperationalDb(async (db) => {
    const { ledgerId } = await requireLiveProfile(db, config);
    const asOf = await dbEvaluationInstant(db);
    let from: string;
    let to: string;
    if (hasFrom && hasTo) {
      from = parseIsoDateStrict(options.from!, '--from');
      to = parseIsoDateStrict(options.to!, '--to');
      assertBoundedRange(from, to);
    } else {
      const today = await currentLocalDateForTimezone(db, config.market.tz);
      from = addDaysIso(today, -6);
      to = addDaysIso(today, 1);
    }
    const rows = await getDailyStatus(db, {
      origin: 'live_http',
      from,
      to,
      asOf,
      sourceKey,
      marketKey: config.market.key,
    });
    const sources = await operatorSourceSummary(db, config);
    return {
      exitCode: 0,
      body: {
        command: 'status',
        status: 'ok',
        ledgerId,
        profile: 'live',
        evaluatedAt: asOf.toISOString(),
        from,
        to,
        source: sourceKey,
        rows,
        sources,
      },
    };
  });
}

async function runSessionCommand<T>(
  options: Record<string, string>,
  config: MarketConfig,
  setup: { verifyClock?: boolean; expectedProfile?: 'live'; evidenceDir?: string },
  body: (session: WriterSession, ctx: DailyContext) => Promise<T>,
  mapResult: (value: T) => { exitCode: number; body: Record<string, unknown> },
): Promise<{ exitCode: number; body: Record<string, unknown> }> {
  const url = requireDatabaseUrl();
  const opened = await runWithWriterSession(
    url,
    {
      requireSchema: true,
      verifyClock: setup.verifyClock ?? true,
      expectedProvisionDigest: config.provisionDigest,
      ...(setup.expectedProfile ? { expectedProfile: setup.expectedProfile } : {}),
    },
    async (session) => {
      const ctx = withContext(session, config, setup.evidenceDir);
      return body(session, ctx);
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return mapResult(opened.value);
}

async function commandEnroll(options: Record<string, string>) {
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const config = await loadOperationalConfig();
  const sourceKey = sourceKeyOption(options.source, config);
  return runSessionCommand(
    options,
    config,
    { expectedProfile: 'live' },
    (session, ctx) =>
      enrollSources(session, ctx, {
        start: options.start!,
        endBefore: options['end-before'] ?? null,
        sourceKey,
        opensLocal: options['opens-at'] ?? null,
        actor,
        reason,
      }),
    (value) => ({
      exitCode: 0,
      body: { ...value, command: 'enroll', ledgerId: value.ledgerId, profile: 'live' },
    }),
  );
}

async function commandEndEnrollment(options: Record<string, string>) {
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const config = await loadOperationalConfig();
  return runSessionCommand(
    options,
    config,
    { expectedProfile: 'live' },
    (session, ctx) =>
      endEnrollment(session, ctx, {
        enrollmentId: options.id!,
        endBefore: options['end-before']!,
        actor,
        reason,
      }),
    (value) => ({
      exitCode: 0,
      body: { command: 'end-enrollment', profile: 'live', ...value },
    }),
  );
}

async function commandDisable(options: Record<string, string>) {
  const sourceKey = requireNonBlank(options.source, '--source');
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  sourceKeyOption(sourceKey, config);
  const result = await disableSourceStandalone(url, { sourceKey, actor, reason });
  return { exitCode: 0, body: { command: 'disable', ...result } };
}

async function commandEnable(options: Record<string, string>) {
  const sourceKey = requireNonBlank(options.source, '--source');
  const expectedDisableId = requireNonBlank(options['expected-disable-id'], '--expected-disable-id');
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const config = await loadOperationalConfig();
  sourceKeyOption(sourceKey, config);
  return runSessionCommand(
    options,
    config,
    { expectedProfile: 'live' },
    (session, ctx) =>
      enableSource(session, ctx, {
        sourceKey,
        expectedDisableId,
        actor,
        reason,
      }),
    (value) => ({
      exitCode: 0,
      body: { ...value, command: 'enable', ledgerId: value.ledgerId, profile: 'live' },
    }),
  );
}

async function commandClearOrigin(options: Record<string, string>) {
  const sourceKey = requireNonBlank(options.source, '--source');
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const config = await loadOperationalConfig();
  sourceKeyOption(sourceKey, config);
  let expectedBlockedAt = options['expected-blocked-at'];
  if (expectedBlockedAt === undefined) {
    expectedBlockedAt = await readOperationalDb(async (db) => {
      await requireLiveProfile(db, config);
      const origin = new URL(config.sources[sourceKey as string]!.homepage).origin;
      const row = await sql<{ blocked_at: Date | null }>`
        select case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at
        from origin_safety where origin = ${origin}
      `.execute(db);
      const blocked = row.rows[0]?.blocked_at;
      if (!blocked) fail('NOT_BLOCKED', `origin ${origin} is not currently blocked`);
      return new Date(blocked).toISOString();
    });
  }
  expectedBlockedAt = requireNonBlank(expectedBlockedAt, '--expected-blocked-at');
  const url = requireDatabaseUrl();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true, expectedProfile: 'live', expectedProvisionDigest: config.provisionDigest },
    async (session) => {
      const ctx = withContext(session, config);
      return clearOrigin(session, ctx, { sourceKey, expectedBlockedAt, actor, reason });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return {
    exitCode: 0,
    body: { command: 'clear-origin', ledgerId: opened.ledgerId, profile: 'live', ...opened.value },
  };
}

async function commandCollect(options: Record<string, string>) {
  if (options.live !== 'true') fail('INVALID_USAGE', 'collect requires --live');
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const acquisition = createLiveAcquisition(config);
  const reporter = createForegroundReporter(config);
  const opened = await runWithWriterSession(
    url,
    {
      requireSchema: true,
      verifyClock: true,
      expectedProfile: 'live',
      expectedProvisionDigest: config.provisionDigest,
      coldStartRetry: true,
      onEvent: (event) => reporter.onSessionEvent(event),
    },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir, reporter);
      return collectDailyCurrentDay(session, ctx, { acquisition });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  const exitCode = collectExitCode(opened.value.results);
  return {
    exitCode,
    body: {
      ...opened.value,
      status: exitCode === 2 ? 'partial' : 'ok',
      command: 'collect',
      ledgerId: opened.ledgerId,
      profile: 'live',
    },
  };
}

async function commandRetry(options: Record<string, string>) {
  if (options.live !== 'true') fail('INVALID_USAGE', 'retry requires --live');
  const runId = requireNonBlank(options['run-id'], '--run-id');
  if (!/^[1-9]\d{0,18}$/.test(runId) || BigInt(runId) > 9223372036854775807n) {
    fail('INVALID_USAGE', '--run-id must be canonical positive decimal');
  }
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const acquisition = createLiveAcquisition(config);
  const reporter = createForegroundReporter(config);
  let cooldownOverride: { actor: string; reason: string } | undefined;
  if (options['override-cooldown'] === 'true') {
    cooldownOverride = {
      actor: requireNonBlank(options.actor, '--actor'),
      reason: requireNonBlank(options.reason, '--reason'),
    };
  } else if (options.actor !== undefined || options.reason !== undefined) {
    fail('INVALID_USAGE', '--actor and --reason require --override-cooldown');
  }
  const opened = await runWithWriterSession(
    url,
    {
      requireSchema: true,
      verifyClock: true,
      expectedProfile: 'live',
      expectedProvisionDigest: config.provisionDigest,
      coldStartRetry: true,
      onEvent: (event) => reporter.onSessionEvent(event),
    },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir, reporter);
      return retryFailedDailyRun(
        session,
        ctx,
        { acquisition },
        { runId, ...(cooldownOverride ? { cooldownOverride } : {}) },
      );
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  const result = opened.value;
  let exitCode = 0;
  if (result.status === 'failed' || result.status === 'quarantined' || result.status === 'review_required') {
    exitCode = 2;
  } else if (result.status === 'skipped') {
    if (result.reasonCode === 'RETRY_INELIGIBLE' || result.reasonCode === 'CONFIG_DRIFT') exitCode = 4;
    else if (result.reasonCode === 'PRE_OPEN' || result.reasonCode === 'WINDOW_CLOSED') exitCode = 0;
    else exitCode = 2;
  }
  return {
    exitCode,
    body: { ...result, command: 'retry', ledgerId: opened.ledgerId, profile: 'live' },
  };
}

async function commandEvidenceInit(options: Record<string, string>) {
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true, expectedProfile: 'live', expectedProvisionDigest: config.provisionDigest },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir);
      return initializeLiveEvidenceRoot(session, ctx, { actor, reason });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return {
    exitCode: 0,
    body: { ...opened.value, command: 'evidence-init', ledgerId: opened.ledgerId, profile: 'live' },
  };
}

async function commandTick() {
  const urls = marketDatabaseUrlsFromEnv();
  const ledgers: MarketLedger[] = [];
  for (const market of MARKETS) {
    const raw = urls[market.key] ?? fail('ENV_REQUIRED', `${market.databaseEnv} is required for tick`);
    const evidenceDir =
      process.env[market.evidenceRootEnv]?.trim() ||
      fail('EVIDENCE_DIR_REQUIRED', `${market.evidenceRootEnv} is required for tick`);
    const url = createOperationalDatabase(raw).url;
    const config = await loadMarketConfig(market.key);
    const options = {
      requireSchema: true,
      verifyClock: true,
      expectedProfile: 'live' as const,
      expectedProvisionDigest: config.provisionDigest,
      coldStartRetry: true,
    };
    ledgers.push({
      config,
      acquisition: createLiveAcquisition(config),
      open: <T>(body: (session: WriterSession, ctx: DailyContext) => Promise<T>) =>
        runWithWriterSession(url, options, (session) =>
          body(session, withContext(session, config, evidenceDir)),
        ),
    });
  }
  const reports = await tick(ledgers);
  const sources = reports.flatMap((report) => report.sources);
  const sheet = sources.some((s) => s.outcome === 'published')
    ? await syncPublishedPortfolioSheetAfterPublication({ databaseUrls: urls })
    : 'not_due';
  const attention = sources.some(needsAttention) || sheet === 'failed' || sheet === 'skipped';
  return {
    exitCode: attention ? 2 : 0,
    body: { status: attention ? 'partial' : 'ok', command: 'tick', reports, sheet },
  };
}

async function commandStorage() {
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true, expectedProfile: 'live', expectedProvisionDigest: config.provisionDigest },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir);
      return storageReport(session, ctx);
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return {
    exitCode: 0,
    body: { ...opened.value, command: 'storage', ledgerId: opened.ledgerId, profile: 'live' },
  };
}

async function commandInspectCapture(options: Record<string, string>) {
  const captureId = requireNonBlank(options['capture-id'], '--capture-id');
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true, expectedProfile: 'live', expectedProvisionDigest: config.provisionDigest },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir);
      return inspectCaptureById(session, ctx, { captureId });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return {
    exitCode: 0,
    body: { ...opened.value, command: 'inspect-capture', ledgerId: opened.ledgerId, profile: 'live' },
  };
}

async function commandInspect(options: Record<string, string>) {
  const interpretationId = requireNonBlank(options['interpretation-id'], '--interpretation-id');
  if (!/^[1-9]\d{0,18}$/.test(interpretationId) || BigInt(interpretationId) > 9223372036854775807n) {
    fail('INVALID_USAGE', '--interpretation-id must be a canonical positive decimal bigint ID');
  }
  const url = requireDatabaseUrl();
  const config = await loadOperationalConfig();
  const evidenceDir = requireEvidenceDir();
  const opened = await runWithWriterSession(
    url,
    { requireSchema: true, verifyClock: true, expectedProfile: 'live', expectedProvisionDigest: config.provisionDigest },
    async (session) => {
      const ctx = withContext(session, config, evidenceDir);
      return inspectInterpretation(session, ctx, { interpretationId });
    },
  );
  if (opened.busy) return { exitCode: 3, body: { status: 'busy', pid: opened.pid } };
  return {
    exitCode: 0,
    body: { ...opened.value, command: 'inspect', ledgerId: opened.ledgerId, profile: 'live' },
  };
}

async function commandReview(options: Record<string, string>, action: 'approve' | 'reject' | 'replay') {
  const interpretationId = requireNonBlank(options['interpretation-id'], '--interpretation-id');
  const actor = requireNonBlank(options.actor, '--actor');
  const reason = requireNonBlank(options.reason, '--reason');
  const expectedPublicationId = options['expected-publication-id'];
  let reviewDigest: string | undefined;
  if (action === 'approve' || action === 'reject') {
    reviewDigest = requireNonBlank(options.digest, '--digest');
    if (!/^[0-9a-f]{64}$/.test(reviewDigest)) {
      fail('INVALID_USAGE', '--digest must be a literal lowercase 64-character SHA-256 hex string');
    }
  }
  const evidenceDir = requireEvidenceDir();
  const config = await loadOperationalConfig();
  return runSessionCommand(
    options,
    config,
    { expectedProfile: 'live', evidenceDir },
    async (session, ctx) =>
      reviewInterpretation(session, ctx, {
        action,
        interpretationId,
        actor,
        reason,
        ...(reviewDigest ? { reviewDigest } : {}),
        ...(expectedPublicationId !== undefined ? { expectedPublicationId } : {}),
      }),
    (value) => ({
      exitCode:
        action === 'replay' && (value.status === 'review_required' || value.status === 'quarantined')
          ? 2
          : 0,
      body: { ...value, command: action, ledgerId: value.ledgerId, profile: 'live' },
    }),
  );
}

async function main(): Promise<{ exitCode: number; body: Record<string, unknown>; text?: string }> {
  const command = process.argv[2];
  const rest = process.argv.slice(3);
  if (!command) fail('INVALID_USAGE', 'usage: daily <command> [options]');
  selectedOperationalMarketKey();
  switch (command) {
    case 'provision': {
      const options = parseOptions(rest, ['actor', 'reason'], ['actor', 'reason']);
      return commandProvision(options);
    }
    case 'validate': {
      parseOptions(rest, []);
      return commandValidate();
    }
    case 'admit': {
      const options = parseOptions(rest, ['source'], []);
      return commandAdmit(options);
    }
    case 'plan': {
      const options = parseOptions(
        rest,
        ['from', 'to', 'proposed-start', 'source'],
        ['from', 'to'],
      );
      return commandPlan(options);
    }
    case 'status': {
      const options = parseOptions(rest, ['from', 'to', 'source', 'brief'], [], ['brief']);
      return commandStatus(options);
    }
    case 'enroll': {
      const options = parseOptions(
        rest,
        ['start', 'end-before', 'source', 'opens-at', 'actor', 'reason'],
        ['start', 'actor', 'reason'],
      );
      return commandEnroll(options);
    }
    case 'end-enrollment': {
      const options = parseOptions(
        rest,
        ['id', 'end-before', 'actor', 'reason'],
        ['id', 'end-before', 'actor', 'reason'],
      );
      return commandEndEnrollment(options);
    }
    case 'disable': {
      const options = parseOptions(rest, ['source', 'actor', 'reason'], ['source', 'actor', 'reason']);
      return commandDisable(options);
    }
    case 'enable': {
      const options = parseOptions(
        rest,
        ['source', 'expected-disable-id', 'actor', 'reason'],
        ['source', 'expected-disable-id', 'actor', 'reason'],
      );
      return commandEnable(options);
    }
    case 'clear-origin':
    case 'origin-clear': {
      const options = parseOptions(
        rest,
        ['source', 'expected-blocked-at', 'actor', 'reason'],
        ['source', 'actor', 'reason'],
      );
      return commandClearOrigin(options);
    }
    case 'evidence-init': {
      const options = parseOptions(rest, ['actor', 'reason'], ['actor', 'reason']);
      return commandEvidenceInit(options);
    }
    case 'tick': {
      parseOptions(rest, []);
      return commandTick();
    }
    case 'storage': {
      parseOptions(rest, []);
      return commandStorage();
    }
    case 'collect': {
      const options = parseOptions(rest, ['live'], ['live'], ['live']);
      return commandCollect(options);
    }
    case 'retry': {
      const options = parseOptions(
        rest,
        ['live', 'run-id', 'actor', 'reason', 'override-cooldown'],
        ['live', 'run-id'],
        ['live', 'override-cooldown'],
      );
      return commandRetry(options);
    }
    case 'inspect-capture': {
      const options = parseOptions(rest, ['capture-id'], ['capture-id']);
      return commandInspectCapture(options);
    }
    case 'inspect': {
      const options = parseOptions(rest, ['interpretation-id'], ['interpretation-id']);
      return commandInspect(options);
    }
    case 'approve': {
      const options = parseOptions(
        rest,
        ['interpretation-id', 'digest', 'actor', 'reason', 'expected-publication-id'],
        ['interpretation-id', 'digest', 'actor', 'reason'],
      );
      return commandReview(options, 'approve');
    }
    case 'reject': {
      const options = parseOptions(
        rest,
        ['interpretation-id', 'digest', 'actor', 'reason'],
        ['interpretation-id', 'digest', 'actor', 'reason'],
      );
      return commandReview(options, 'reject');
    }
    case 'replay': {
      const options = parseOptions(
        rest,
        ['interpretation-id', 'actor', 'reason', 'expected-publication-id'],
        ['interpretation-id', 'actor', 'reason'],
      );
      return commandReview(options, 'replay');
    }
    default:
      fail('INVALID_USAGE', `unknown command: ${command}`);
  }
}

function looksLikeDbFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    code?: unknown;
    message?: unknown;
    detail?: unknown;
    hint?: unknown;
    severity?: unknown;
  };
  if (typeof record.code === 'string') {
    if (/^[0-9A-Z]{5}$/.test(record.code)) return true;
    if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|EHOSTUNREACH|EAI_AGAIN)/.test(record.code)) {
      return true;
    }
  }
  if (
    typeof record.severity === 'string' ||
    typeof record.detail === 'string' ||
    typeof record.hint === 'string'
  ) {
    return true;
  }
  return (
    typeof record.message === 'string' &&
    /connection terminated|timeout exceeded|query read timeout|read timeout|connection timeout|terminating connection|timeout expired|cancel(l)?ing statement/i.test(
      record.message,
    )
  );
}

const SAFE_READ_ERROR_MESSAGES: Record<string, string> = {
  INVALID_QUERY: 'Invalid query',
  INVALID_DATE: 'Invalid date',
  INVALID_RANGE: 'Invalid range',
  MARKET_NOT_FOUND: 'Market not found',
  CONFIG_NOT_FOUND: 'Configuration not found',
  READ_UNAVAILABLE: 'Ledger temporarily unavailable',
  READ_INCONSISTENT: 'Ledger data is inconsistent',
  INTERNAL_ERROR: 'Internal error',
};

function producedActivePublication(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  if (typeof record.publicationId === 'string' && record.publicationId.length > 0) return true;
  if (!Array.isArray(record.results)) return false;
  return record.results.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const publicationId = (entry as Record<string, unknown>).publicationId;
    return typeof publicationId === 'string' && publicationId.length > 0;
  });
}

async function run(): Promise<void> {
  try {
    const result = await main();
    if (result.text !== undefined) console.log(result.text);
    else console.log(JSON.stringify(result.body, null, 2));
    process.exitCode = result.exitCode;
    if (producedActivePublication(result.body)) {
      const marketKey = selectedOperationalMarketKey();
      const url = marketDatabaseUrl(marketKey);
      if (typeof url === 'string' && url.trim() !== '') {
        // Delivery failure is reported separately; the committed publication result and exit code stay intact.
        await syncPublishedPortfolioSheetAfterPublication({
          databaseUrls: { [marketKey]: url },
          selectedMarketKey: marketKey,
        });
      }
    }
  } catch (error) {
    if (error instanceof SessionError) {
      console.log(
        JSON.stringify(
          {
            status: 'indeterminate',
            code: error.kind === 'owner_lost' ? 'SESSION_LOST' : 'COMMIT_UNKNOWN',
            message: error.message,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
    } else if (error instanceof ClockSkewError) {
      console.log(JSON.stringify({ status: 'refused', code: 'CLOCK_SKEW', message: error.message }, null, 2));
      process.exitCode = 4;
    } else if (error instanceof ReadError) {
      const message = SAFE_READ_ERROR_MESSAGES[error.code] ?? 'Read failed';
      console.log(JSON.stringify({ status: 'error', code: error.code, message }, null, 2));
      process.exitCode = error.code.startsWith('INVALID_') ? 4 : 1;
    } else if (error instanceof DailyError) {
      console.log(JSON.stringify({ status: 'error', code: error.code, message: error.message }, null, 2));
      process.exitCode = 4;
    } else if (looksLikeDbFailure(error)) {
      console.log(
        JSON.stringify(
          { status: 'error', code: 'READ_UNAVAILABLE', message: 'Ledger temporarily unavailable' },
          null,
          2,
        ),
      );
      process.exitCode = 1;
    } else {
      const message = error instanceof Error ? error.message : 'unknown error';
      const code = message.startsWith('CONFIG_DRIFT')
        ? 'CONFIG_DRIFT'
        : message.startsWith('ENV_PROXY_REFUSED')
          ? 'ENV_PROXY_REFUSED'
          : message.startsWith('Ledger profile is')
            ? 'WRONG_PROFILE'
            : /not initialized|Unsupported ledger schema/i.test(message)
              ? 'NOT_PROVISIONED'
              : 'INTERNAL_ERROR';
      const outputMessage = code === 'INTERNAL_ERROR' ? 'Unexpected failure' : message;
      console.log(JSON.stringify({ status: 'error', code, message: outputMessage }, null, 2));
      process.exitCode = code === 'INTERNAL_ERROR' ? 1 : 4;
    }
  }
}

const HOST_LOCK_FREE = new Set(['validate', 'plan', 'status', 'disable']);
const command = process.argv[2] ?? '';
if (HOST_LOCK_FREE.has(command)) {
  await run();
} else {
  const locked = await withHostLock(run);
  if (locked.busy) {
    console.log(JSON.stringify({ status: 'busy', scope: 'host' }, null, 2));
    process.exitCode = 3;
  }
}
