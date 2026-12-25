import { sql } from 'kysely';
import { resolveDailyAdapter, type DailyContext } from './daily-clock.js';
import type { Acquisition, DispatchInput, Reservation, WireResult } from './daily-acquisition.js';
import { addDaysIso, listExpectedSlots, localDateAt, slotGeometry, type CalendarSlot } from './daily-calendar.js';
import { DailyError } from './errors.js';
import { saveEvidence } from './evidence.js';
import { assertLiveStorageHeadroom, verifyLiveEvidenceRoot } from './live-evidence.js';
import type { Tx } from './executor.js';
import { stageInterpretationTx, type StageCaptureInput } from './interpretation.js';
import { ensureBlobTx } from './persistence.js';
import { getLedgerIdentity } from './profile-guard.js';
import { publishTx } from './publication.js';
import {
  buildManifest,
  REVIEWED_SAFETY_CALENDAR_TIMEZONE,
  type ReviewedBoundary,
  type ReviewedRequiredRequest,
  type ReviewedSourceKey,
  type SafetyPolicy,
} from './reviewed-config.js';
import { releaseStopTx } from './source-release.js';
import { SessionError, type WriterSession } from './writer-session.js';

export interface AttemptResult {
  scopeId: string;
  enrollmentId: string;
  localDate: string;
  sourceKey: string;
  runId: string | null;
  attempt: number | null;
  status:
    | 'skipped'
    | 'failed'
    | 'quarantined'
    | 'review_required'
    | 'published'
    | 'already_published';
  reasonCode: string;
  interpretationId: string | null;
  publicationId: string | null;
}

export interface RecoveredRunSummary {
  runId: string;
  reasonCode: string;
  blockedOrigins: string[];
}

export interface CollectionResult {
  status: 'ok' | 'partial';
  ledgerId: string;
  results: AttemptResult[];
  recovered: RecoveredRunSummary[];
}

const ORDINARY_NO_WORK_SKIP = new Set([
  'PRE_OPEN',
  'NOT_ENROLLED',
  'WINDOW_CLOSED',
  'POLICY_DISABLED',
  'ALREADY_PUBLISHED',
]);

/** Shared CLI classification: any non-ordinary skip, hold, quarantine or failure needs attention. */
export function attemptNeedsAttention(result: AttemptResult): boolean {
  if (result.status === 'failed' || result.status === 'quarantined' || result.status === 'review_required') {
    return true;
  }
  if (result.status === 'skipped') return !ORDINARY_NO_WORK_SKIP.has(result.reasonCode);
  return false;
}

export function collectExitCode(results: readonly AttemptResult[]): number {
  return results.some(attemptNeedsAttention) ? 2 : 0;
}

export interface CollectionRuntime {
  acquisition: Acquisition;
  /**
   * Legacy simulation-only flag retained for old tests; real daily gates decide publication
   * from the reviewed comparable baseline. Never read by live production composition.
   */
  automaticVerdict?: boolean;
}
export type SimulationRuntime = CollectionRuntime;

async function assertLivePreconditions(session: WriterSession, ctx: DailyContext): Promise<void> {
  if (ctx.profile !== 'live') return;
  const verified = await verifyLiveEvidenceRoot(session, ctx);
  const sources = Object.keys(ctx.config.sources).length;
  await assertLiveStorageHeadroom(
    verified.root,
    ctx.config.safetyPolicy,
    ctx.config.safetyPolicy.maxReservationsPerMoscowDate * sources,
  );
}

const TRANSIENT_REASONS = new Set(['DNS', 'CONNECT', 'TIMEOUT', 'RESET', 'HTTP_TRANSIENT']);

function expectedOriginFor(ctx: DailyContext): 'live_http' | 'simulation' {
  return ctx.profile === 'live' ? 'live_http' : 'simulation';
}

function parseRetryAfter(value: string | null, completionAt: Date): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    if (trimmed.length > 12) return new Date(8.64e15);
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    return new Date(completionAt.getTime() + seconds * 1000);
  }
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  const date = new Date(parsed);
  return date.getTime() > completionAt.getTime() ? date : completionAt;
}

function localDateText(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

async function expireUnknownDispatchLocks(session: WriterSession, ctx: DailyContext): Promise<void> {
  if (ctx.profile !== 'live') return;
  const now = await ctx.clock.wall();
  const rows = await session.db
    .selectFrom('origin_safety')
    .select(['origin', 'blocked_at', 'block_reason'])
    .where('block_reason', '=', 'UNKNOWN_DISPATCH')
    .execute();
  if (rows.length === 0) return;
  const sources = await session.db.selectFrom('source').select(['id', 'homepage']).execute();
  const today = localDateText(now, REVIEWED_SAFETY_CALENDAR_TIMEZONE);
  for (const row of rows) {
    if (!row.blocked_at) continue;
    const blockedAt = new Date(row.blocked_at);
    if (localDateText(blockedAt, REVIEWED_SAFETY_CALENDAR_TIMEZONE) >= today) continue;
    const sourceId = sources.find((source) => {
      try {
        return new URL(source.homepage).origin === row.origin;
      } catch {
        return false;
      }
    })?.id;
    if (!sourceId) continue;
    await session.transaction(async (trx) => {
      const changed = await trx
        .updateTable('origin_safety')
        .set({ blocked_at: null, block_reason: null, updated_at: now })
        .where('origin', '=', row.origin)
        .where('block_reason', '=', 'UNKNOWN_DISPATCH')
        .where('blocked_at', '=', blockedAt)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows ?? 0) !== 1) return;
      const linked = await sql<{ id: string }>`
        select id::text from dispatch_event
        where origin = ${row.origin} and phase = 'outcome' and outcome = 'unknown'
        order by id
      `.execute(trx);
      await trx
        .insertInto('ledger_decision')
        .values({
          action: 'origin_clear',
          actor: 'daily-recovery',
          reason: 'UNKNOWN_DATE_ELAPSED',
          decided_at: now,
          source_id: sourceId,
          enrollment_id: null,
          prior_interpretation_id: null,
          new_interpretation_id: null,
          prior_publication_id: null,
          new_publication_id: null,
          expected_publication_id: null,
          detail: {
            origin: row.origin,
            priorBlockedAt: blockedAt.toISOString(),
            priorBlockReason: 'UNKNOWN_DISPATCH',
            automaticDateExpiry: true,
            linkedReservationIds: linked.rows.map((entry) => entry.id),
          },
        })
        .execute();
    });
  }
}

function nextLocalMidnight(instant: Date, timezone: string): Date {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const localParts = (date: Date): Record<string, number> =>
    Object.fromEntries(
      formatter
        .formatToParts(date)
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)]),
    );
  const parts = localParts(instant);
  const nextDayAsUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day! + 1);
  // Resolve the next local midnight against the zone offset at that instant (DST safe).
  let candidate = nextDayAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const probe = localParts(new Date(candidate));
    const probeLocalAsUtc = Date.UTC(
      probe.year!,
      probe.month! - 1,
      probe.day!,
      probe.hour ?? 0,
      probe.minute ?? 0,
      probe.second ?? 0,
    );
    const offsetMs = probeLocalAsUtc - candidate;
    const next = nextDayAsUtc - offsetMs;
    if (next === candidate) break;
    candidate = next;
  }
  return new Date(candidate);
}

async function upsertNextAllowed(
  trx: Tx,
  origin: string,
  base: Date,
  spacingMs: number,
  retryAfterAt: Date | null,
): Promise<void> {
  await sql`
    insert into origin_safety(origin, next_allowed_at, updated_at)
    values (
      ${origin},
      greatest(${base.toISOString()}::timestamptz + (${Math.trunc(spacingMs)} * interval '1 millisecond'),
                coalesce(${retryAfterAt ? retryAfterAt.toISOString() : null}::timestamptz, '-infinity'::timestamptz)),
      ${base.toISOString()}::timestamptz
    )
    on conflict (origin) do update
      set next_allowed_at = greatest(origin_safety.next_allowed_at, excluded.next_allowed_at),
          updated_at = excluded.updated_at
  `.execute(trx);
}

interface SafetySnapshot {
  nextAllowedAt: Date | null;
  blockedAt: Date | null;
  blockReason: string | null;
}

async function readSafety(db: Tx | WriterSession['db'], origin: string): Promise<SafetySnapshot> {
  const result = await sql<{
    next_allowed_at: Date | null;
    blocked_at: Date | null;
    block_reason: string | null;
  }>`
    select
      case when next_allowed_at = '-infinity'::timestamptz then null else next_allowed_at end as next_allowed_at,
      case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at,
      block_reason
    from origin_safety where origin = ${origin}
  `.execute(db);
  const row = result.rows[0];
  return {
    nextAllowedAt: row?.next_allowed_at ? new Date(row.next_allowed_at) : null,
    blockedAt: row?.blocked_at ? new Date(row.blocked_at) : null,
    blockReason: row?.block_reason ?? null,
  };
}

export async function countSafetyDateReservations(
  db: Tx | WriterSession['db'],
  origin: string,
  now: Date,
): Promise<number> {
  const result = await sql<{ count: number }>`
    with bounds as (
      select (date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${REVIEWED_SAFETY_CALENDAR_TIMEZONE}) at time zone ${REVIEWED_SAFETY_CALENDAR_TIMEZONE}) as lo,
             ((date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${REVIEWED_SAFETY_CALENDAR_TIMEZONE}) + interval '1 day') at time zone ${REVIEWED_SAFETY_CALENDAR_TIMEZONE}) as hi
    )
    select count(*)::int as count from dispatch_event, bounds
    where phase = 'reserved' and origin = ${origin}
      and event_at >= bounds.lo and event_at < bounds.hi
  `.execute(db);
  return Number(result.rows[0]?.count ?? 0);
}

function projectedCompletion(
  nowMs: number,
  nextAllowedMs: number,
  count: number,
  policy: SafetyPolicy,
): number {
  let cursor = nowMs;
  let originNext = Math.max(nowMs, nextAllowedMs);
  for (let index = 0; index < count; index += 1) {
    const start = Math.max(cursor, originNext);
    cursor = start + policy.requestTimeoutMs;
    originNext = start + policy.minSpacingMs;
  }
  return cursor;
}

async function preflightOrigin(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    origin: string;
    remainingCount: number;
    closingAt: Date;
    now: Date;
    policy: SafetyPolicy;
  },
): Promise<{ allowed: boolean; reasonCode: string | null; nextAllowedAt: Date | null }> {
  void ctx;
  const safety = await readSafety(session.db, input.origin);
  if (safety.blockedAt !== null) {
    return { allowed: false, reasonCode: 'ORIGIN_BLOCKED', nextAllowedAt: null };
  }
  const count = await countSafetyDateReservations(session.db, input.origin, input.now);
  if (count + input.remainingCount > input.policy.maxReservationsPerMoscowDate) {
    return { allowed: false, reasonCode: 'QUOTA_EXHAUSTED', nextAllowedAt: null };
  }
  const nextMs = safety.nextAllowedAt ? safety.nextAllowedAt.getTime() : input.now.getTime();
  const completion = projectedCompletion(
    input.now.getTime(),
    nextMs,
    input.remainingCount,
    input.policy,
  );
  if (!Number.isFinite(completion) || completion + input.policy.endMarginMs >= input.closingAt.getTime()) {
    return { allowed: false, reasonCode: 'WINDOW_INSUFFICIENT', nextAllowedAt: safety.nextAllowedAt };
  }
  return { allowed: true, reasonCode: null, nextAllowedAt: safety.nextAllowedAt };
}

async function completePredicate(
  trx: Tx,
  runId: string,
): Promise<{ complete: boolean; lastVerifiedAt: Date | null }> {
  const result = await sql<{ complete: boolean; last_verified_at: Date | null }>`
    with required as (
      select j.req->>'key' as key from run r
      cross join lateral jsonb_array_elements(r.manifest->'expectedRequests') j(req)
      where r.id = ${runId}::bigint
    ),
    selected as (
      select c.request_key as key, c.id, c.verified_at
      from capture c join dispatch_event d on d.capture_id = c.id
      where c.run_id = ${runId}::bigint and d.run_id = ${runId}::bigint
        and d.phase = 'outcome' and d.outcome = 'captured' and c.status = 200 and c.body_hash = d.body_hash
    )
    select
      (select count(*) from required) > 0
      and (select count(*) from required) = (select count(*) from selected)
      and not exists(select key from required except select key from selected)
      and not exists(select key from selected except select key from required) as complete,
      (select max(verified_at) from selected) as last_verified_at
  `.execute(trx);
  const row = result.rows[0];
  return {
    complete: row?.complete === true,
    lastVerifiedAt: row?.last_verified_at ? new Date(row.last_verified_at) : null,
  };
}

async function terminalStats(
  trx: Tx,
  runId: string,
  initial?: { interpretationId: string | null; state: string | null; publicationId: string | null },
): Promise<Record<string, unknown>> {
  const runRow = await trx
    .selectFrom('run')
    .select('manifest')
    .where('id', '=', runId)
    .executeTakeFirstOrThrow();
  const manifest = (runRow.manifest ?? {}) as { expectedRequests?: Array<{ key?: string }> };
  const expectedKeys = (manifest.expectedRequests ?? [])
    .map((request) => request.key)
    .filter((key): key is string => typeof key === 'string');
  const eventResult = await sql<{
    request_key: string;
    ordinal: number;
    phase: string;
    outcome: string | null;
    reason_code: string | null;
    byte_count: string | null;
    capture_id: string | null;
  }>`
    select request_key, ordinal, phase, outcome, reason_code, byte_count, capture_id
    from dispatch_event where run_id = ${runId}::bigint order by request_key, ordinal, id
  `.execute(trx);
  const captures = await trx
    .selectFrom('capture')
    .select(['id', 'request_key', 'verified_at'])
    .where('run_id', '=', runId)
    .execute();
  const captureByKey = new Map(captures.map((row) => [row.request_key, row]));
  const events = eventResult.rows;
  const requestOutcomes = expectedKeys.map((key) => {
    const reservations = events.filter((row) => row.request_key === key && row.phase === 'reserved');
    const outcomes = events.filter((row) => row.request_key === key && row.phase === 'outcome');
    const capture = captureByKey.get(key);
    let state: 'selected' | 'failed' | 'unknown' | 'not_dispatched';
    if (capture) state = 'selected';
    else if (outcomes.some((row) => row.outcome === 'unknown')) state = 'unknown';
    else if (
      outcomes.some(
        (row) => row.outcome !== null && row.outcome !== 'not_sent' && row.outcome !== 'unknown',
      )
    ) {
      state = 'failed';
    } else state = 'not_dispatched';
    const lastOutcome = outcomes[outcomes.length - 1];
    return {
      key,
      state,
      ordinals: reservations.map((row) => Number(row.ordinal)),
      reasonCode: lastOutcome?.reason_code ?? (capture ? 'CAPTURED' : null),
    };
  });
  let bytesObserved = 0n;
  for (const row of events) {
    if (row.byte_count !== null) bytesObserved += BigInt(String(row.byte_count));
  }
  const selectedCount = requestOutcomes.filter((row) => row.state === 'selected').length;
  const complete =
    expectedKeys.length > 0 &&
    selectedCount === expectedKeys.length &&
    requestOutcomes.every((row) => row.state === 'selected');
  let initialRow = initial;
  if (!initialRow) {
    const root = await trx
      .selectFrom('interpretation')
      .select(['id', 'state'])
      .where('run_id', '=', runId)
      .where('supersedes_id', 'is', null)
      .orderBy('id')
      .executeTakeFirst();
    let pubId: string | null = null;
    if (root) {
      const pub = await trx
        .selectFrom('publication')
        .select('id')
        .where('interpretation_id', '=', root.id)
        .orderBy('id')
        .executeTakeFirst();
      pubId = pub?.id ?? null;
    }
    initialRow = {
      interpretationId: root?.id ?? null,
      state: root?.state ?? null,
      publicationId: pubId,
    };
  }
  const lastVerified = captures.reduce<Date | null>((latest, row) => {
    const date = new Date(row.verified_at);
    return !latest || date.getTime() > latest.getTime() ? date : latest;
  }, null);
  return {
    format: 1,
    required: expectedKeys.length,
    reserved: events.filter((row) => row.phase === 'reserved').length,
    selected: selectedCount,
    actualResponses: events.filter(
      (row) =>
        row.phase === 'outcome' &&
        row.outcome !== null &&
        ['captured', 'http_error', 'blocked', 'late', 'invalid_response'].includes(row.outcome),
    ).length,
    unknownDispatches: events.filter((row) => row.phase === 'outcome' && row.outcome === 'unknown').length,
    failedDispatches: events.filter(
      (row) =>
        row.phase === 'outcome' &&
        row.outcome !== null &&
        ['transport_error', 'http_error', 'blocked', 'invalid_response', 'late'].includes(row.outcome),
    ).length,
    bytesObserved: bytesObserved.toString(),
    lastVerifiedAt: lastVerified ? lastVerified.toISOString() : null,
    requestOutcomes,
    initialInterpretationId: initialRow?.interpretationId ?? null,
    initialInterpretationState: initialRow?.state ?? null,
    initialPublicationId: initialRow?.publicationId ?? null,
    acquisitionComplete: complete,
  };
}

async function finishFailedRunTx(
  trx: Tx,
  input: {
    runId: string;
    reasonCode: string;
    retryable: boolean;
    now: Date;
    acquisitionCompletedAt?: Date | null;
  },
): Promise<void> {
  const stats = await terminalStats(trx, input.runId);
  const updated = await trx
    .updateTable('run')
    .set({
      status: 'failed',
      reason_code: input.reasonCode,
      retryable: input.retryable,
      finished_at: input.now,
      acquisition_completed_at: input.acquisitionCompletedAt ?? null,
      stats,
    })
    .where('id', '=', input.runId)
    .where('status', '=', 'running')
    .returning('id')
    .executeTakeFirst();
  if (!updated) {
    throw new DailyError('INTEGRITY_ERROR', `running attempt ${input.runId} was not resolved exactly once`);
  }
}

async function blockOrigin(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    origin: string;
    sourceId: string;
    enrollmentId: string | null;
    reason: string;
    runId: string;
  },
): Promise<void> {
  const now = await ctx.clock.wall();
  await session.transaction(async (trx) => {
    await sql`
      insert into origin_safety(origin, next_allowed_at, blocked_at, block_reason, updated_at)
      values (${input.origin}, '-infinity'::timestamptz, ${now.toISOString()}::timestamptz,
              ${input.reason}, ${now.toISOString()}::timestamptz)
      on conflict (origin) do update
        set blocked_at = coalesce(origin_safety.blocked_at, excluded.blocked_at),
            block_reason = case when origin_safety.blocked_at is null then excluded.block_reason else origin_safety.block_reason end,
            updated_at = excluded.updated_at
    `.execute(trx);
    await trx
      .insertInto('ledger_decision')
      .values({
        action: 'origin_block',
        actor: 'daily-collector',
        reason: input.reason,
        decided_at: now,
        source_id: input.sourceId,
        enrollment_id: input.enrollmentId,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: { origin: input.origin, reason: input.reason, runId: input.runId },
      })
      .execute();
  });
}

export async function recoverStaleDailyAttempts(
  session: WriterSession,
  ctx: DailyContext,
): Promise<RecoveredRunSummary[]> {
  const origin = expectedOriginFor(ctx);
  const running = await session.db
    .selectFrom('run')
    .select(['id', 'scope_id', 'enrollment_id', 'local_date', 'started_at'])
    .where('acquisition_origin', '=', origin)
    .where('status', '=', 'running')
    .orderBy('id')
    .execute();
  const recovered: RecoveredRunSummary[] = [];
  for (const candidate of running) {
    const summary = await session.transaction(async (trx) => {
      const pre = await trx
        .selectFrom('run')
        .select(['id', 'scope_id', 'enrollment_id', 'local_date', 'started_at', 'status'])
        .where('id', '=', candidate.id)
        .forUpdate()
        .executeTakeFirst();
      if (!pre || pre.status !== 'running') return null;
      const now = await ctx.clock.wall();
      if (now.getTime() < new Date(pre.started_at).getTime()) {
        throw new DailyError('CLOCK_REGRESSION', 'recovery clock precedes attempt start');
      }
      const accepted = await trx
        .selectFrom('interpretation')
        .select('id')
        .where('run_id', '=', pre.id)
        .where('state', '=', 'accepted')
        .executeTakeFirst();
      const anyPublication = await trx
        .selectFrom('publication as p')
        .innerJoin('interpretation as i', 'i.id', 'p.interpretation_id')
        .select('p.id')
        .where('i.run_id', '=', pre.id)
        .executeTakeFirst();
      const rooted = await trx
        .selectFrom('interpretation')
        .select('id')
        .where('run_id', '=', pre.id)
        .where('supersedes_id', 'is', null)
        .executeTakeFirst();
      if (accepted || anyPublication || rooted) {
        throw new DailyError('INTEGRITY_ERROR', `running attempt ${pre.id} already has terminal interpretation/publication facts`);
      }
      const unmatchedResult = await sql<{
        id: string;
        request_key: string;
        ordinal: number;
        origin: string;
        event_at: Date;
      }>`
        select d.id::text, d.request_key, d.ordinal, d.origin, d.event_at
        from dispatch_event d
        where d.run_id = ${pre.id}::bigint and d.phase = 'reserved'
          and not exists(select 1 from dispatch_event x where x.reservation_id = d.id)
        order by d.id
      `.execute(trx);
      const unmatched = unmatchedResult.rows;
      const blockedOrigins: string[] = [];
      if (unmatched.length > 0) {
        const sourceRow = await trx
          .selectFrom('scope')
          .innerJoin('source', 'source.id', 'scope.source_id')
          .select('source.id')
          .where('scope.id', '=', pre.scope_id)
          .executeTakeFirstOrThrow();
        const byOrigin = new Map<string, string[]>();
        for (const reservation of unmatched) {
          if (now.getTime() < new Date(reservation.event_at).getTime()) {
            throw new DailyError('CLOCK_REGRESSION', 'recovery clock precedes reservation event');
          }
          await trx
            .insertInto('dispatch_event')
            .values({
              run_id: pre.id,
              request_key: reservation.request_key,
              ordinal: reservation.ordinal,
              reservation_id: reservation.id,
              phase: 'outcome',
              origin: reservation.origin,
              event_at: now,
              outcome: 'unknown',
              reason_code: 'INTERRUPTED',
              http_status: null,
              byte_count: null,
              elapsed_ms: null,
              retry_after_at: null,
              body_hash: null,
              capture_id: null,
              detail: { recovery: true, runId: pre.id },
            })
            .execute();
          const list = byOrigin.get(reservation.origin) ?? [];
          list.push(reservation.id);
          byOrigin.set(reservation.origin, list);
        }
        for (const [blockedOrigin, ids] of byOrigin) {
          await sql`
            insert into origin_safety(origin, next_allowed_at, blocked_at, block_reason, updated_at)
            values (${blockedOrigin}, '-infinity'::timestamptz, ${now.toISOString()}::timestamptz,
                    'UNKNOWN_DISPATCH', ${now.toISOString()}::timestamptz)
            on conflict (origin) do update
              set blocked_at = coalesce(origin_safety.blocked_at, excluded.blocked_at),
                  block_reason = case when origin_safety.blocked_at is null then excluded.block_reason else origin_safety.block_reason end,
                  updated_at = excluded.updated_at
          `.execute(trx);
          await trx
            .insertInto('ledger_decision')
            .values({
              action: 'origin_block',
              actor: 'daily-recovery',
              reason: 'UNKNOWN_DISPATCH',
              decided_at: now,
              source_id: sourceRow.id,
              enrollment_id: pre.enrollment_id,
              prior_interpretation_id: null,
              new_interpretation_id: null,
              prior_publication_id: null,
              new_publication_id: null,
              expected_publication_id: null,
              detail: {
                origin: blockedOrigin,
                runId: pre.id,
                reservationIds: ids,
                reason: 'UNKNOWN_DISPATCH',
              },
            })
            .execute();
          blockedOrigins.push(blockedOrigin);
        }
      }
      const complete = await completePredicate(trx, pre.id);
      if (complete.complete && complete.lastVerifiedAt) {
        if (complete.lastVerifiedAt.getTime() > now.getTime()) {
          throw new DailyError('CLOCK_REGRESSION', 'recovered completion time exceeds current clock');
        }
      }
      const hardOutcome = await trx
        .selectFrom('dispatch_event')
        .select('id')
        .where('run_id', '=', pre.id)
        .where('phase', '=', 'outcome')
        .where((eb) =>
          eb.or([
            eb('outcome', '=', 'blocked'),
            eb('reason_code', 'in', ['HTTP_DENIED', 'TLS', 'UNSAFE_REDIRECT', 'ORIGIN_BLOCKED']),
          ]),
        )
        .executeTakeFirst();
      const reasonCode =
        unmatched.length > 0
          ? 'INTERRUPTED'
          : complete.complete
            ? 'INTERRUPTED_AFTER_CAPTURE'
            : 'INTERRUPTED';
      const retryable = unmatched.length === 0 && !hardOutcome;
      await finishFailedRunTx(trx, {
        runId: pre.id,
        reasonCode,
        retryable,
        now,
        acquisitionCompletedAt: complete.complete && complete.lastVerifiedAt ? complete.lastVerifiedAt : null,
      });
      return { runId: pre.id, reasonCode, blockedOrigins };
    });
    if (summary) recovered.push(summary);
  }
  return recovered;
}

interface OutcomeBase {
  runId: string;
  request: ReviewedRequiredRequest;
  reservation: Reservation;
  eventAt: Date;
  elapsedMs: number;
  spacingMs: number;
}

async function recordSimpleOutcome(
  session: WriterSession,
  ctx: DailyContext,
  input: OutcomeBase & {
    outcome: 'transport_error' | 'http_error' | 'blocked' | 'invalid_response' | 'late' | 'not_sent';
    reasonCode: string;
    httpStatus: number | null;
    byteCount: string | null;
    retryAfterAt: Date | null;
    detail: Record<string, unknown>;
  },
): Promise<void> {
  if (input.eventAt.getTime() < input.reservation.reservedAt.getTime()) {
    throw new DailyError('CLOCK_REGRESSION', 'outcome event precedes reservation');
  }
  await session.transaction(async (trx) => {
    const runRow = await trx
      .selectFrom('run')
      .select('status')
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!runRow || runRow.status !== 'running') {
      throw new DailyError('INTEGRITY_ERROR', 'attempt is not running during outcome persistence');
    }
    await sql`select origin from origin_safety where origin = ${input.reservation.origin} for update`.execute(trx);
    await trx
      .insertInto('dispatch_event')
      .values({
        run_id: input.runId,
        request_key: input.request.key,
        ordinal: input.reservation.ordinal,
        reservation_id: input.reservation.reservationId,
        phase: 'outcome',
        origin: input.reservation.origin,
        event_at: input.eventAt,
        outcome: input.outcome,
        reason_code: input.reasonCode,
        http_status: input.httpStatus,
        byte_count: input.byteCount,
        elapsed_ms: input.elapsedMs,
        retry_after_at: input.retryAfterAt,
        body_hash: null,
        capture_id: null,
        detail: input.detail,
      })
      .execute();
    await upsertNextAllowed(
      trx,
      input.reservation.origin,
      input.eventAt,
      input.spacingMs,
      input.retryAfterAt,
    );
  });
  void ctx;
}

async function recordCapturedOutcome(
  session: WriterSession,
  ctx: DailyContext,
  input: OutcomeBase & {
    fetchedAt: Date;
    verifiedAt: Date;
    bodyHash: string;
    byteCount: string;
    bytes: Uint8Array;
    saved: { sha256: string; storageKey: string; sizeBytes: string };
  },
): Promise<StageCaptureInput> {
  if (input.fetchedAt.getTime() < input.reservation.reservedAt.getTime()) {
    throw new DailyError('CLOCK_REGRESSION', 'capture fetch time precedes reservation');
  }
  if (input.verifiedAt.getTime() < input.fetchedAt.getTime()) {
    throw new DailyError('CLOCK_REGRESSION', 'capture verification precedes fetch');
  }
  return session.transaction(async (trx) => {
    const runRow = await trx
      .selectFrom('run')
      .select('status')
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!runRow || runRow.status !== 'running') {
      throw new DailyError('INTEGRITY_ERROR', 'attempt is not running during capture persistence');
    }
    await sql`select origin from origin_safety where origin = ${input.reservation.origin} for update`.execute(trx);
    await ensureBlobTx(trx, input.saved, new Date());
    const capture = await trx
      .insertInto('capture')
      .values({
        run_id: input.runId,
        request_key: input.request.key,
        fetched_at: input.fetchedAt,
        verified_at: input.verifiedAt,
        status: 200,
        redacted_url: input.request.url,
        body_hash: input.saved.sha256,
        headers_safe: { finalUrl: input.request.url },
        prior_capture_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('dispatch_event')
      .values({
        run_id: input.runId,
        request_key: input.request.key,
        ordinal: input.reservation.ordinal,
        reservation_id: input.reservation.reservationId,
        phase: 'outcome',
        origin: input.reservation.origin,
        event_at: input.verifiedAt,
        outcome: 'captured',
        reason_code: 'CAPTURED',
        http_status: 200,
        byte_count: input.byteCount,
        elapsed_ms: input.elapsedMs,
        retry_after_at: null,
        body_hash: input.saved.sha256,
        capture_id: capture.id,
        detail: { httpStatus: 200 },
      })
      .execute();
    await upsertNextAllowed(
      trx,
      input.reservation.origin,
      input.verifiedAt,
      input.spacingMs,
      null,
    );
    return {
      captureId: capture.id,
      requestKey: input.request.key,
      url: input.request.url,
      finalUrl: input.request.url,
      status: 200,
      bytes: input.bytes,
      fetchedAt: input.fetchedAt.toISOString(),
      verifiedAt: input.verifiedAt.toISOString(),
      bodyHash: input.saved.sha256,
    };
  });
}

async function finishStoppedAttempt(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    slot: CalendarSlot;
    runId: string;
    attempt: number;
    reasonCode: string;
    retryable: boolean;
  },
): Promise<AttemptResult> {
  const now = await ctx.clock.wall();
  return session.transaction(async (trx) => {
    await trx.selectFrom('scope').select('id').where('id', '=', input.slot.scopeId).forUpdate().executeTakeFirstOrThrow();
    const source = await trx
      .selectFrom('source')
      .select('enabled')
      .where('id', '=', input.slot.sourceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const complete = await completePredicate(trx, input.runId);
    const finalReason = !source.enabled ? 'POLICY_DISABLED' : input.reasonCode;
    const retryable = finalReason === 'POLICY_DISABLED' ? false : input.retryable;
    const acquisitionCompletedAt =
      complete.complete && complete.lastVerifiedAt ? complete.lastVerifiedAt : null;
    if (acquisitionCompletedAt && acquisitionCompletedAt.getTime() > now.getTime()) {
      throw new DailyError('CLOCK_REGRESSION', 'completion time exceeds current clock');
    }
    await finishFailedRunTx(trx, {
      runId: input.runId,
      reasonCode: finalReason,
      retryable,
      now,
      acquisitionCompletedAt,
    });
    return {
      scopeId: input.slot.scopeId,
      enrollmentId: input.slot.enrollmentId,
      localDate: input.slot.localDate,
      sourceKey: input.slot.sourceKey,
      runId: input.runId,
      attempt: input.attempt,
      status: 'failed' as const,
      reasonCode: finalReason,
      interpretationId: null,
      publicationId: null,
    };
  });
}

async function finishQuarantinedAttempt(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    slot: CalendarSlot;
    boundary: ReviewedBoundary;
    boundaryDigest: string;
    runId: string;
    attempt: number;
    reasonCode: string;
    captured: Map<string, StageCaptureInput>;
  },
): Promise<AttemptResult> {
  const now = await ctx.clock.wall();
  return session.transaction(async (trx) => {
    const identity = await getLedgerIdentity(trx);
    if (identity.profile !== ctx.profile) {
      throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}'`);
    }
    await trx.selectFrom('scope').select('id').where('id', '=', input.slot.scopeId).forUpdate().executeTakeFirstOrThrow();
    const source = await trx
      .selectFrom('source')
      .select('enabled')
      .where('id', '=', input.slot.sourceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const runRow = await trx
      .selectFrom('run')
      .select('status')
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (runRow.status !== 'running') {
      throw new DailyError('INTEGRITY_ERROR', 'attempt is not running during quarantine persistence');
    }
    if (!source.enabled) {
      await finishFailedRunTx(trx, {
        runId: input.runId,
        reasonCode: 'POLICY_DISABLED',
        retryable: false,
        now,
        acquisitionCompletedAt: null,
      });
      return {
        scopeId: input.slot.scopeId,
        enrollmentId: input.slot.enrollmentId,
        localDate: input.slot.localDate,
        sourceKey: input.slot.sourceKey,
        runId: input.runId,
        attempt: input.attempt,
        status: 'failed' as const,
        reasonCode: 'POLICY_DISABLED',
        interpretationId: null,
        publicationId: null,
      };
    }
    const adapter = resolveDailyAdapter(ctx, input.boundary.adapterBuild, input.slot.sourceKey as ReviewedSourceKey);
    const staged = await stageInterpretationTx(trx, {
      runId: input.runId,
      scopeId: input.slot.scopeId,
      sourceId: input.slot.sourceId,
      sourceKey: input.slot.sourceKey,
      policyId: input.slot.policyId,
      scheduledFor: input.slot.slotKey,
      adapter,
      adapterBuild: input.boundary.adapterBuild,
      rulesVersion: input.boundary.rulesVersion,
      catalogVersion: input.boundary.catalogVersion,
      expectedRequests: input.boundary.expectedRequests,
      requiredRequests: input.boundary.expectedRequests,
      daily: true,
      marketCountry: input.boundary.scope.country,
      marketRegion: input.boundary.scope.region,
      marketKey: input.boundary.marketKey,
      listingRows: ctx.config.sources[input.slot.sourceKey]?.listingRows === true,
      marketCurrency: ctx.config.currency,
      scopeSpec: { ...input.boundary.scope, timezone: input.slot.timezone },
      captures: input.boundary.expectedRequests
        .map((request) => input.captured.get(request.key))
        .filter((capture): capture is StageCaptureInput => capture !== undefined),
      priorInterpretationId: null,
      purpose: 'initial',
      createdAt: now,
      hardDispatchReasons: [input.reasonCode],
      baseline: null,
      expectedSourceSellerKey: input.boundary.expectedRequests[0]?.sellerKey ?? null,
    });
    const stats = await terminalStats(trx, input.runId, {
      interpretationId: staged.interpretationId,
      state: staged.state,
      publicationId: null,
    });
    const updated = await trx
      .updateTable('run')
      .set({
        status: 'quarantined',
        reason_code: input.reasonCode,
        retryable: false,
        finished_at: now,
        acquisition_completed_at: null,
        stats,
      })
      .where('id', '=', input.runId)
      .where('status', '=', 'running')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw new DailyError('INTEGRITY_ERROR', 'quarantine transition did not resolve one running attempt');
    return {
      scopeId: input.slot.scopeId,
      enrollmentId: input.slot.enrollmentId,
      localDate: input.slot.localDate,
      sourceKey: input.slot.sourceKey,
      runId: input.runId,
      attempt: input.attempt,
      status: 'quarantined' as const,
      reasonCode: input.reasonCode,
      interpretationId: staged.interpretationId,
      publicationId: null,
    };
  });
}

async function findApprovedBaseline(
  trx: Tx,
  input: {
    sourceId: string;
    origin: 'live_http' | 'simulation';
    slotKey: Date;
    comparisonDigest: string;
    contractDigest: string | null;
  },
): Promise<{ eligible: boolean; interpretationId: string | null }> {
  const result = await sql<{ interpretation_id: string }>`
    select i.id::text as interpretation_id
    from ledger_decision d
    join interpretation i on i.id = d.new_interpretation_id
    join publication p on p.interpretation_id = i.id
    join run r on r.id = i.run_id
    join daily_enrollment e on e.id = r.enrollment_id
    where d.action in ('approve','correct')
      and d.source_id = ${input.sourceId}::bigint
      and r.acquisition_origin = ${input.origin}
      and r.scheduled_for < ${input.slotKey.toISOString()}::timestamptz
      and i.state = 'accepted'
      and e.boundary->>'comparisonDigest' = ${input.comparisonDigest}
      and e.boundary->>'contractDigest' = ${input.contractDigest}
    order by r.scheduled_for desc, d.id desc
    limit 1
  `.execute(trx);
  const row = result.rows[0];
  return { eligible: row !== undefined, interpretationId: row?.interpretation_id ?? null };
}

interface OpenedRun {
  runId: string;
  attempt: number;
  startedAt: Date;
}

async function executeDailyRun(
  session: WriterSession,
  ctx: DailyContext,
  runtime: CollectionRuntime,
  input: {
    slot: CalendarSlot;
    boundary: ReviewedBoundary;
    boundaryDigest: string;
    runId: string;
    attempt: number;
    startedAt: Date;
    initialNow: Date;
  },
): Promise<AttemptResult> {
  const { slot, boundary, boundaryDigest, runId, attempt, startedAt } = input;
  const origin = expectedOriginFor(ctx);
  const policy = boundary.policy.safety;
  const scopeDeadlineMono = ctx.clock.monotonicMs() + policy.scopeTimeoutMs;
  const expected = boundary.expectedRequests;
  const behavior: {
    fatal: { kind: 'fail' | 'quarantine'; reasonCode: string; retryable: boolean } | null;
  } = { fatal: null };
  const captured = new Map<string, StageCaptureInput>();

  // Initial whole-pass preflight: a preventive gate produces a failed attempt with zero dispatches.
  if (expected.length > 0) {
    const origins = [...new Set(expected.map((request) => request.origin))];
    for (const requestOrigin of origins) {
      const groupCount = expected.filter((request) => request.origin === requestOrigin).length;
      const pre = await preflightOrigin(session, ctx, {
        origin: requestOrigin,
        remainingCount: groupCount,
        closingAt: slot.closesAt,
        now: input.initialNow,
        policy,
      });
      if (!pre.allowed) {
        return finishStoppedAttempt(session, ctx, {
          slot,
          runId,
          attempt,
          reasonCode: pre.reasonCode ?? 'WINDOW_INSUFFICIENT',
          retryable: false,
        });
      }
    }
  }

  try {
    for (let index = 0; index < expected.length && behavior.fatal === null; index += 1) {
      const request = expected[index]!;
      let ordinal = 1;
      let capturedThis = false;
      while (!capturedThis && behavior.fatal === null) {
        // Wait for persisted spacing/Retry-After outside any transaction.
        const safetyBefore = await readSafety(session.db, request.origin);
        const nowBefore = await ctx.clock.wall();
        if (safetyBefore.blockedAt !== null) {
          behavior.fatal = { kind: 'fail', reasonCode: 'ORIGIN_BLOCKED', retryable: false };
          break;
        }
        if (safetyBefore.nextAllowedAt && safetyBefore.nextAllowedAt.getTime() > nowBefore.getTime()) {
          const waitMs = safetyBefore.nextAllowedAt.getTime() - nowBefore.getTime();
          if (nowBefore.getTime() + waitMs >= slot.closesAt.getTime()) {
            behavior.fatal = { kind: 'fail', reasonCode: 'WINDOW_CLOSED', retryable: false };
            break;
          }
          ctx.onWait?.({
            durationMs: waitMs,
            resumeAt: safetyBefore.nextAllowedAt,
            reason: 'origin_pacing',
          });
          await ctx.clock.wait(waitMs, session.signal);
          if (session.signal.aborted) {
            throw new SessionError('owner_lost', 'session aborted during cooldown wait');
          }
          ctx.onCollecting?.(slot.sourceKey);
          continue;
        }

        const reserveResult = await session.transaction(async (trx) => {
          const source = await trx
            .selectFrom('source')
            .select(['id', 'enabled'])
            .where('id', '=', slot.sourceId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          if (!source.enabled) {
            return { kind: 'stop' as const, reasonCode: 'POLICY_DISABLED', retryable: false };
          }
          const safetyResult = await sql<{
            next_allowed_at: Date | null;
            blocked_at: Date | null;
          }>`
            select
              case when next_allowed_at = '-infinity'::timestamptz then null else next_allowed_at end as next_allowed_at,
              case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at
            from origin_safety where origin = ${request.origin} for update
          `.execute(trx);
          const safety = safetyResult.rows[0];
          const nowTx = await ctx.clock.wall();
          if (safety?.blocked_at) {
            return { kind: 'stop' as const, reasonCode: 'ORIGIN_BLOCKED', retryable: false };
          }
          if (safety?.next_allowed_at && new Date(safety.next_allowed_at).getTime() > nowTx.getTime()) {
            return { kind: 'wait' as const, until: new Date(safety.next_allowed_at) };
          }
          const runRow = await trx
            .selectFrom('run')
            .select('status')
            .where('id', '=', runId)
            .executeTakeFirst();
          if (!runRow || runRow.status !== 'running') {
            return { kind: 'stop' as const, reasonCode: 'INTERRUPTED', retryable: false };
          }
          if (nowTx.getTime() < new Date(startedAt).getTime()) {
            throw new DailyError('CLOCK_REGRESSION', 'reservation clock precedes attempt start');
          }
          if (nowTx.getTime() < slot.opensAt.getTime()) {
            return { kind: 'stop' as const, reasonCode: 'PRE_OPEN', retryable: false };
          }
          if (nowTx.getTime() >= slot.closesAt.getTime()) {
            return { kind: 'stop' as const, reasonCode: 'WINDOW_CLOSED', retryable: false };
          }
          const existingCapture = await trx
            .selectFrom('capture')
            .select('id')
            .where('run_id', '=', runId)
            .where('request_key', '=', request.key)
            .executeTakeFirst();
          if (existingCapture) {
            return { kind: 'stop' as const, reasonCode: 'ALREADY_CAPTURED', retryable: false };
          }
          const ordRow = await sql<{ max_ord: number }>`
            select coalesce(max(ordinal), 0)::int as max_ord from dispatch_event
            where run_id = ${runId}::bigint and request_key = ${request.key} and phase = 'reserved'
          `.execute(trx);
          const nextOrdinal = Number(ordRow.rows[0]?.max_ord ?? 0) + 1;
          if (nextOrdinal !== ordinal) {
            return { kind: 'stop' as const, reasonCode: 'INTERNAL_ERROR', retryable: false };
          }
          if (ordinal > policy.maxDispatchesPerKey) {
            return { kind: 'stop' as const, reasonCode: 'QUOTA_EXHAUSTED', retryable: false };
          }
          if (ordinal > 1) {
            const previousOutcome = await trx
              .selectFrom('dispatch_event')
              .select(['outcome', 'reason_code'])
              .where('run_id', '=', runId)
              .where('request_key', '=', request.key)
              .where('phase', '=', 'outcome')
              .where('ordinal', '=', ordinal - 1)
              .executeTakeFirst();
            if (!previousOutcome || !TRANSIENT_REASONS.has(previousOutcome.reason_code ?? '')) {
              return { kind: 'stop' as const, reasonCode: 'RETRY_INELIGIBLE', retryable: false };
            }
          }
          const count = await countSafetyDateReservations(trx, request.origin, nowTx);
          const remaining = expected.slice(index);
          if (count + remaining.length > policy.maxReservationsPerMoscowDate) {
            return { kind: 'stop' as const, reasonCode: 'QUOTA_EXHAUSTED', retryable: false };
          }
          const waitMs = safety?.next_allowed_at
            ? Math.max(0, new Date(safety.next_allowed_at).getTime() - nowTx.getTime())
            : 0;
          const worstRemainingMs =
            waitMs +
            remaining.length * policy.requestTimeoutMs +
            Math.max(0, remaining.length - 1) * policy.minSpacingMs;
          const fitsWindow =
            Number.isFinite(worstRemainingMs) &&
            nowTx.getTime() + worstRemainingMs <= slot.closesAt.getTime() - policy.endMarginMs;
          const fitsScope =
            Number.isFinite(worstRemainingMs) &&
            ctx.clock.monotonicMs() + worstRemainingMs <= scopeDeadlineMono;
          if (!fitsWindow || !fitsScope) {
            return { kind: 'stop' as const, reasonCode: 'WINDOW_INSUFFICIENT', retryable: false };
          }
          if (ordinal > 1) {
            const nextMs = safety?.next_allowed_at
              ? Math.max(nowTx.getTime(), new Date(safety.next_allowed_at).getTime())
              : nowTx.getTime();
            const completion = projectedCompletion(nowTx.getTime(), nextMs, remaining.length, policy);
            if (!Number.isFinite(completion) || completion + policy.endMarginMs >= slot.closesAt.getTime()) {
              return { kind: 'stop' as const, reasonCode: 'WINDOW_INSUFFICIENT', retryable: false };
            }
          }
          const inserted = await trx
            .insertInto('dispatch_event')
            .values({
              run_id: runId,
              request_key: request.key,
              ordinal,
              reservation_id: null,
              phase: 'reserved',
              origin: request.origin,
              event_at: nowTx,
              outcome: null,
              reason_code: null,
              http_status: null,
              byte_count: null,
              elapsed_ms: null,
              retry_after_at: null,
              body_hash: null,
              capture_id: null,
              detail: {},
            })
            .returning(['id', 'event_at'])
            .executeTakeFirstOrThrow();
          const reservedAt = new Date(inserted.event_at);
          await upsertNextAllowed(trx, request.origin, reservedAt, policy.minSpacingMs, null);
          const reservation: Reservation = {
            reservationId: inserted.id,
            runId,
            requestKey: request.key,
            origin: request.origin,
            ordinal,
            reservedAt,
            closesAt: slot.closesAt,
          };
          return { kind: 'send' as const, reservation };
        });

        if (reserveResult.kind === 'wait') {
          const nowWait = await ctx.clock.wall();
          const waitMs = reserveResult.until.getTime() - nowWait.getTime();
          if (waitMs > 0) {
            if (nowWait.getTime() + waitMs >= slot.closesAt.getTime()) {
              behavior.fatal = { kind: 'fail', reasonCode: 'WINDOW_CLOSED', retryable: false };
              break;
            }
            ctx.onWait?.({
              durationMs: waitMs,
              resumeAt: reserveResult.until,
              reason: 'origin_pacing',
            });
            await ctx.clock.wait(waitMs, session.signal);
            if (session.signal.aborted) {
              throw new SessionError('owner_lost', 'session aborted during cooldown wait');
            }
            ctx.onCollecting?.(slot.sourceKey);
          }
          continue;
        }
        if (reserveResult.kind === 'stop') {
          behavior.fatal = {
            kind: 'fail',
            reasonCode: reserveResult.reasonCode,
            retryable: reserveResult.retryable,
          };
          break;
        }
        const reservation = reserveResult.reservation;

        const gate = await session.transaction(async (trx) => {
          const source = await trx
            .selectFrom('source')
            .select('enabled')
            .where('id', '=', slot.sourceId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          const safety = await readSafety(trx, request.origin);
          const runRow = await trx
            .selectFrom('run')
            .select('status')
            .where('id', '=', runId)
            .executeTakeFirst();
          const reservationRow = await trx
            .selectFrom('dispatch_event')
            .select('id')
            .where('id', '=', reservation.reservationId)
            .where('run_id', '=', runId)
            .executeTakeFirst();
          const nowGate = await ctx.clock.wall();
          if (!source.enabled) return { allowed: false as const, reasonCode: 'POLICY_DISABLED' };
          if (safety.blockedAt !== null) return { allowed: false as const, reasonCode: 'ORIGIN_BLOCKED' };
          if (!runRow || runRow.status !== 'running') return { allowed: false as const, reasonCode: 'INTERRUPTED' };
          if (!reservationRow) return { allowed: false as const, reasonCode: 'INTEGRITY_ERROR' };
          if (nowGate.getTime() < slot.opensAt.getTime() || nowGate.getTime() >= slot.closesAt.getTime()) {
            return { allowed: false as const, reasonCode: 'WINDOW_CLOSED' };
          }
          return { allowed: true as const, fetchedAt: nowGate };
        });

        if (!gate.allowed) {
          const notSentAt = await ctx.clock.wall();
          if (notSentAt.getTime() < reservation.reservedAt.getTime()) {
            throw new DailyError('CLOCK_REGRESSION', 'not_sent outcome precedes reservation');
          }
          await recordSimpleOutcome(session, ctx, {
            runId,
            request,
            reservation,
            eventAt: notSentAt,
            elapsedMs: 0,
            spacingMs: policy.minSpacingMs,
            outcome: 'not_sent',
            reasonCode: gate.reasonCode,
            httpStatus: null,
            byteCount: null,
            retryAfterAt: null,
            detail: {},
          });
          behavior.fatal = { kind: 'fail', reasonCode: gate.reasonCode, retryable: false };
          break;
        }

        await session.assertOwned();
        if (session.signal.aborted) {
          throw new SessionError('owner_lost', 'PostgreSQL session was lost before dispatch');
        }
        const startMono = ctx.clock.monotonicMs();
        let wire: WireResult;
        try {
          wire = await runtime.acquisition.dispatch({
            request,
            contextId: request.requestContextId,
            ordinal,
            timeoutMs: policy.requestTimeoutMs,
            maxBytes: policy.maxResponseBytes,
            signal: session.signal,
          });
        } catch (error) {
          if (session.signal.aborted || error instanceof SessionError) {
            throw new SessionError('owner_lost', 'session lost during transport', error);
          }
          throw error;
        }
        if (session.signal.aborted) throw new SessionError('owner_lost', 'session lost during transport');
        const completionAt = await ctx.clock.wall();
        if (session.signal.aborted) throw new SessionError('owner_lost', 'session lost during transport');
        const elapsedMs = Math.max(
          0,
          Math.min(2_147_483_647, Math.round(ctx.clock.monotonicMs() - startMono)),
        );

        let transient = false;
        let transientReason = '';
        let blockAfterOutcome = false;

        const recordOutcome = async (input: {
          outcome: 'transport_error' | 'http_error' | 'blocked' | 'invalid_response' | 'late' | 'not_sent';
          reasonCode: string;
          httpStatus: number | null;
          byteCount: string | null;
          retryAfterAt: Date | null;
          detail: Record<string, unknown>;
        }) => {
          await recordSimpleOutcome(session, ctx, {
            runId,
            request,
            reservation,
            eventAt: completionAt,
            elapsedMs,
            spacingMs: policy.minSpacingMs,
            ...input,
          });
        };

        if (wire.kind === 'response' && wire.status === 200) {
          if (
            completionAt.getTime() >= slot.closesAt.getTime() ||
            completionAt.getTime() < slot.opensAt.getTime()
          ) {
            await recordOutcome({
              outcome: 'late',
              reasonCode: 'WINDOW_CLOSED',
              httpStatus: 200,
              byteCount: String(wire.bytes.length),
              retryAfterAt: null,
              detail: { late: true, status: 200 },
            });
            behavior.fatal = { kind: 'fail', reasonCode: 'WINDOW_CLOSED', retryable: false };
          } else if (wire.finalUrl !== request.url) {
            await recordOutcome({
              outcome: 'invalid_response',
              reasonCode: 'UNSAFE_REDIRECT',
              httpStatus: 200,
              byteCount: String(wire.bytes.length),
              retryAfterAt: null,
              detail: { finalUrl: 'mismatch' },
            });
            blockAfterOutcome = true;
            behavior.fatal = { kind: 'quarantine', reasonCode: 'UNSAFE_REDIRECT', retryable: false };
          } else {
            let saved: { sha256: string; storageKey: string; sizeBytes: string } | null = null;
            if (ctx.evidenceDir) {
              try {
                saved = await saveEvidence(
                  ctx.evidenceDir,
                  wire.bytes,
                  ctx.profile === 'live' ? { createRoot: false } : {},
                );
              } catch {
                saved = null;
              }
            }
            if (!saved) {
              await recordOutcome({
                outcome: 'http_error',
                reasonCode: 'EVIDENCE_IO',
                httpStatus: 200,
                byteCount: String(wire.bytes.length),
                retryAfterAt: null,
                detail: { status: 200 },
              });
              behavior.fatal = { kind: 'fail', reasonCode: 'EVIDENCE_IO', retryable: false };
            } else {
              const capture = await recordCapturedOutcome(session, ctx, {
                runId,
                request,
                reservation,
                eventAt: completionAt,
                elapsedMs,
                spacingMs: policy.minSpacingMs,
                fetchedAt: gate.fetchedAt,
                verifiedAt: completionAt,
                bodyHash: saved.sha256,
                byteCount: String(wire.bytes.length),
                bytes: wire.bytes,
                saved,
              });
              captured.set(request.key, capture);
              capturedThis = true;
            }
          }
        } else if (
          wire.kind === 'response' ||
          wire.kind === 'http_status'
        ) {
          const status = wire.status;
          const retryRaw = wire.retryAfter;
          const responseBytes =
            wire.kind === 'response' ? wire.bytes.length : wire.bytesRead;
          if (
            completionAt.getTime() >= slot.closesAt.getTime() ||
            completionAt.getTime() < slot.opensAt.getTime()
          ) {
            await recordOutcome({
              outcome: 'late',
              reasonCode: 'WINDOW_CLOSED',
              httpStatus: status,
              byteCount: String(responseBytes),
              retryAfterAt: null,
              detail: { late: true, status },
            });
            behavior.fatal = { kind: 'fail', reasonCode: 'WINDOW_CLOSED', retryable: false };
          } else if (wire.kind === 'response' && wire.finalUrl !== request.url) {
            await recordOutcome({
              outcome: 'invalid_response',
              reasonCode: 'UNSAFE_REDIRECT',
              httpStatus: status,
              byteCount: String(responseBytes),
              retryAfterAt: null,
              detail: { finalUrl: 'mismatch' },
            });
            blockAfterOutcome = true;
            behavior.fatal = { kind: 'quarantine', reasonCode: 'UNSAFE_REDIRECT', retryable: false };
          } else {
            const retryAfterAt = parseRetryAfter(retryRaw, completionAt);
            if (status === 403) {
              await recordOutcome({
                outcome: 'blocked',
                reasonCode: 'HTTP_403',
                httpStatus: 403,
                byteCount: String(responseBytes),
                retryAfterAt,
                detail: { status: 403 },
              });
              blockAfterOutcome = true;
              behavior.fatal = { kind: 'quarantine', reasonCode: 'HTTP_403', retryable: false };
            } else if (status === 401 || status === 451) {
              await recordOutcome({
                outcome: 'blocked',
                reasonCode: 'HTTP_DENIED',
                httpStatus: status,
                byteCount: String(responseBytes),
                retryAfterAt,
                detail: { status },
              });
              blockAfterOutcome = true;
              behavior.fatal = { kind: 'quarantine', reasonCode: 'HTTP_DENIED', retryable: false };
            } else if (status === 429) {
              const imposed = retryAfterAt ?? nextLocalMidnight(completionAt, slot.timezone);
              await recordOutcome({
                outcome: 'http_error',
                reasonCode: 'HTTP_429',
                httpStatus: 429,
                byteCount: String(responseBytes),
                retryAfterAt: imposed,
                detail: { status: 429 },
              });
              behavior.fatal = { kind: 'fail', reasonCode: 'HTTP_429', retryable: false };
            } else if (status === 404 || status === 410) {
              await recordOutcome({
                outcome: 'http_error',
                reasonCode: 'HTTP_NOT_FOUND',
                httpStatus: status,
                byteCount: String(responseBytes),
                retryAfterAt,
                detail: { status },
              });
              behavior.fatal = { kind: 'quarantine', reasonCode: 'HTTP_NOT_FOUND', retryable: false };
            } else if (status === 500 || status === 502 || status === 503 || status === 504) {
              await recordOutcome({
                outcome: 'http_error',
                reasonCode: 'HTTP_TRANSIENT',
                httpStatus: status,
                byteCount: String(responseBytes),
                retryAfterAt,
                detail: { status },
              });
              transient = true;
              transientReason = 'HTTP_TRANSIENT';
            } else {
              await recordOutcome({
                outcome: 'http_error',
                reasonCode: status === 408 ? 'HTTP_408' : status >= 500 ? `HTTP_${status}` : 'HTTP_STATUS',
                httpStatus: status,
                byteCount: String(responseBytes),
                retryAfterAt,
                detail: { status },
              });
              behavior.fatal = {
                kind: 'quarantine',
                reasonCode: status === 408 ? 'HTTP_408' : status >= 500 ? `HTTP_${status}` : 'HTTP_STATUS',
                retryable: false,
              };
            }
          }
        } else if (wire.kind === 'transport_error') {
          const retryable =
            wire.retryable ??
            (wire.code === 'DNS' || wire.code === 'CONNECT' || wire.code === 'TIMEOUT' || wire.code === 'RESET');
          if (wire.code === 'ABORTED') {
            if (session.signal.aborted) {
              throw new SessionError('owner_lost', 'transport aborted by session loss');
            }
            await recordOutcome({
              outcome: 'transport_error',
              reasonCode: 'ABORTED',
              httpStatus: null,
              byteCount: wire.bytesRead !== null ? String(wire.bytesRead) : null,
              retryAfterAt: null,
              detail: {},
            });
            behavior.fatal = { kind: 'fail', reasonCode: 'ABORTED', retryable: false };
          } else if (wire.code === 'TLS') {
            await recordOutcome({
              outcome: 'transport_error',
              reasonCode: 'TLS',
              httpStatus: null,
              byteCount: wire.bytesRead !== null ? String(wire.bytesRead) : null,
              retryAfterAt: null,
              detail: {},
            });
            blockAfterOutcome = true;
            behavior.fatal = { kind: 'fail', reasonCode: 'TLS', retryable: false };
          } else {
            await recordOutcome({
              outcome: 'transport_error',
              reasonCode: wire.code,
              httpStatus: null,
              byteCount: wire.bytesRead !== null ? String(wire.bytesRead) : null,
              retryAfterAt: null,
              detail: { retryable },
            });
            if (retryable) {
              transient = true;
              transientReason = wire.code;
            } else {
              behavior.fatal = { kind: 'fail', reasonCode: wire.code, retryable: false };
            }
          }
        } else if (wire.kind === 'invalid_response') {
          await recordOutcome({
            outcome: 'invalid_response',
            reasonCode: wire.code,
            httpStatus: wire.status,
            byteCount: wire.bytesRead !== null ? String(wire.bytesRead) : null,
            retryAfterAt: null,
            detail: {},
          });
          if (wire.code === 'UNSAFE_REDIRECT') blockAfterOutcome = true;
          behavior.fatal = { kind: 'quarantine', reasonCode: wire.code, retryable: false };
        } else {
          // Exhaustive guard for future WireResult variants: never assume a body exists.
          behavior.fatal = { kind: 'fail', reasonCode: 'INVALID_BODY', retryable: false };
        }

        if (blockAfterOutcome) {
          await blockOrigin(session, ctx, {
            origin: request.origin,
            sourceId: slot.sourceId,
            enrollmentId: slot.enrollmentId,
            reason: behavior.fatal?.reasonCode ?? 'UNSAFE_RESPONSE',
            runId,
          });
        }
        if (transient && behavior.fatal === null) {
          let canRetry = false;
          if (ordinal < policy.maxDispatchesPerKey) {
            const nowCheck = await ctx.clock.wall();
            const remaining = expected.slice(index);
            const pre = await preflightOrigin(session, ctx, {
              origin: request.origin,
              remainingCount: remaining.length,
              closingAt: slot.closesAt,
              now: nowCheck,
              policy,
            });
            canRetry = pre.allowed;
          }
          if (canRetry) {
            ordinal += 1;
            continue;
          }
          behavior.fatal = { kind: 'fail', reasonCode: transientReason, retryable: true };
        }
        if (behavior.fatal !== null) break;
      }
      if (!capturedThis) break;
    }

    if (behavior.fatal !== null) {
      if (behavior.fatal.kind === 'quarantine') {
        return await finishQuarantinedAttempt(session, ctx, {
          slot,
          boundary,
          boundaryDigest,
          runId,
          attempt,
          reasonCode: behavior.fatal.reasonCode,
          captured,
        });
      }
      return await finishStoppedAttempt(session, ctx, {
        slot,
        runId,
        attempt,
        reasonCode: behavior.fatal.reasonCode,
        retryable: behavior.fatal.retryable,
      });
    }

    const finalResult = await (async () => {
      try {
        return await session.transaction(async (trx) => {
          const identity = await getLedgerIdentity(trx);
          if (identity.profile !== ctx.profile) {
            throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}'`);
          }
          await trx.selectFrom('scope').select('id').where('id', '=', slot.scopeId).forUpdate().executeTakeFirstOrThrow();
          const source = await trx
            .selectFrom('source')
            .select(['id', 'enabled'])
            .where('id', '=', slot.sourceId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          const runRow = await trx
            .selectFrom('run')
            .select('status')
            .where('id', '=', runId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          if (runRow.status !== 'running') {
            throw new DailyError('INTEGRITY_ERROR', 'attempt is not running during finalization');
          }
          const nowFinal = await ctx.clock.wall();
          const byExpected: StageCaptureInput[] = expected.map((requestItem) => {
            const capture = captured.get(requestItem.key);
            if (!capture) throw new DailyError('INTEGRITY_ERROR', `missing selected capture ${requestItem.key}`);
            return capture;
          });
          const maxVerifiedMs = byExpected.reduce(
            (max, capture) => Math.max(max, Date.parse(capture.verifiedAt)),
            0,
          );
          const maxVerified = new Date(maxVerifiedMs);
          if (!source.enabled) {
            const stats = await terminalStats(trx, runId);
            const updated = await trx
              .updateTable('run')
              .set({
                status: 'failed',
                reason_code: 'POLICY_DISABLED',
                retryable: false,
                finished_at: nowFinal,
                acquisition_completed_at: maxVerified,
                stats,
              })
              .where('id', '=', runId)
              .where('status', '=', 'running')
              .returning('id')
              .executeTakeFirst();
            if (!updated) throw new DailyError('INTEGRITY_ERROR', 'disabled finalization did not resolve running attempt');
            return { kind: 'policy_failed' as const };
          }
          const enrollment = await trx
            .selectFrom('daily_enrollment')
            .select([
              'id',
              'scope_id',
              'boundary_digest',
              'timezone',
              'policy_id',
              sql<string>`to_char(starts_on, 'YYYY-MM-DD')`.as('starts_on'),
              sql<string | null>`case when ends_before is null then null else to_char(ends_before, 'YYYY-MM-DD') end`.as('ends_before'),
            ])
            .where('id', '=', slot.enrollmentId)
            .executeTakeFirst();
          if (
            !enrollment ||
            enrollment.scope_id !== slot.scopeId ||
            enrollment.boundary_digest !== boundaryDigest ||
            enrollment.policy_id !== slot.policyId ||
            enrollment.starts_on > slot.localDate ||
            (enrollment.ends_before !== null && enrollment.ends_before <= slot.localDate)
          ) {
            throw new DailyError('CALENDAR_INVALID', 'enrollment no longer covers the selected local date');
          }
          const baseline = await findApprovedBaseline(trx, {
            sourceId: slot.sourceId,
            origin,
            slotKey: slot.slotKey,
            comparisonDigest: boundary.comparisonDigest,
            contractDigest: boundary.contractDigest ?? null,
          });
          const adapter = resolveDailyAdapter(ctx, boundary.adapterBuild, slot.sourceKey as ReviewedSourceKey);
          const staged = await stageInterpretationTx(trx, {
            runId,
            scopeId: slot.scopeId,
            sourceId: slot.sourceId,
            sourceKey: slot.sourceKey,
            policyId: slot.policyId,
            scheduledFor: slot.slotKey,
            adapter,
            adapterBuild: boundary.adapterBuild,
            rulesVersion: boundary.rulesVersion,
            catalogVersion: boundary.catalogVersion,
            expectedRequests: expected,
            requiredRequests: expected,
            daily: true,
            marketCountry: boundary.scope.country,
            marketRegion: boundary.scope.region,
            marketKey: boundary.marketKey,
            listingRows: ctx.config.sources[slot.sourceKey]?.listingRows === true,
            marketCurrency: ctx.config.currency,
            scopeSpec: { ...boundary.scope, timezone: slot.timezone },
            captures: byExpected,
            priorInterpretationId: null,
            purpose: 'initial',
            createdAt: nowFinal,
            baseline: {
              eligible: baseline.eligible,
              baselineInterpretationId: baseline.interpretationId,
              holdReason: baseline.eligible ? 'DRIFT_GATE_NOT_READY' : 'BASELINE_REQUIRED',
            },
            expectedSourceSellerKey: expected[0]?.sellerKey ?? null,
          });
          let publicationId: string | null = null;
          if (staged.state === 'accepted') {
            const publication = await publishTx(
              trx,
              {
                interpretationId: staged.interpretationId,
                scopeId: slot.scopeId,
                scheduledFor: slot.slotKey,
                mode: { kind: 'initial' },
              },
              nowFinal,
            );
            publicationId = publication.publicationId;
          }
          if (maxVerified.getTime() > nowFinal.getTime()) {
            throw new DailyError('CLOCK_REGRESSION', 'verified capture time exceeds finalization clock');
          }
          const runStatus =
            staged.state === 'accepted' || staged.state === 'review_required' ? 'completed' : 'quarantined';
          const reasonCode =
            staged.state === 'accepted'
              ? 'PUBLISHED'
              : staged.state === 'review_required'
                ? 'REVIEW_REQUIRED'
                : 'HARD_GATE';
          const stats = await terminalStats(trx, runId, {
            interpretationId: staged.interpretationId,
            state: staged.state,
            publicationId,
          });
          const updated = await trx
            .updateTable('run')
            .set({
              status: runStatus,
              reason_code: reasonCode,
              retryable: false,
              finished_at: nowFinal,
              acquisition_completed_at: maxVerified,
              stats,
            })
            .where('id', '=', runId)
            .where('status', '=', 'running')
            .returning('id')
            .executeTakeFirst();
          if (!updated) throw new DailyError('INTEGRITY_ERROR', 'terminal update did not resolve one running attempt');
          return { kind: 'done' as const, staged, publicationId, reasonCode };
        });
      } catch (error) {
        if (error instanceof SessionError) throw error;
        const nowRecovered = await ctx.clock.wall();
        const recoveredFailure = await session.transaction(async (trx) => {
          const runRow = await trx
            .selectFrom('run')
            .select('status')
            .where('id', '=', runId)
            .executeTakeFirst();
          if (!runRow || runRow.status !== 'running') return false;
          const complete = await completePredicate(trx, runId);
          await finishFailedRunTx(trx, {
            runId,
            reasonCode: 'INTERNAL_ERROR',
            retryable: false,
            now: nowRecovered,
            acquisitionCompletedAt:
              complete.complete && complete.lastVerifiedAt ? complete.lastVerifiedAt : null,
          });
          return true;
        });
        if (recoveredFailure) {
          return {
            kind: 'failed_internal' as const,
          };
        }
        throw error;
      }
    })();

    if (finalResult.kind === 'policy_failed') {
      return {
        scopeId: slot.scopeId,
        enrollmentId: slot.enrollmentId,
        localDate: slot.localDate,
        sourceKey: slot.sourceKey,
        runId,
        attempt,
        status: 'failed',
        reasonCode: 'POLICY_DISABLED',
        interpretationId: null,
        publicationId: null,
      };
    }
    if (finalResult.kind === 'failed_internal') {
      return {
        scopeId: slot.scopeId,
        enrollmentId: slot.enrollmentId,
        localDate: slot.localDate,
        sourceKey: slot.sourceKey,
        runId,
        attempt,
        status: 'failed',
        reasonCode: 'INTERNAL_ERROR',
        interpretationId: null,
        publicationId: null,
      };
    }
    return {
      scopeId: slot.scopeId,
      enrollmentId: slot.enrollmentId,
      localDate: slot.localDate,
      sourceKey: slot.sourceKey,
      runId,
      attempt,
      status:
        finalResult.staged.state === 'accepted'
          ? 'published'
          : finalResult.staged.state === 'review_required'
            ? 'review_required'
            : 'quarantined',
      reasonCode: finalResult.reasonCode,
      interpretationId: finalResult.staged.interpretationId,
      publicationId: finalResult.publicationId,
    };
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw error;
  }
}

async function findActivePublication(
  db: Tx | WriterSession['db'],
  slot: CalendarSlot,
): Promise<
  | {
      publicationId: string;
      interpretationId: string;
      interpretationState: string;
      runId: string;
      attempt: number;
      enrollmentId: string | null;
      localDate: string | null;
      origin: string;
      runScopeId: string;
    }
  | undefined
> {
  return db
    .selectFrom('publication as p')
    .innerJoin('interpretation as i', 'i.id', 'p.interpretation_id')
    .innerJoin('run as r', 'r.id', 'i.run_id')
    .select([
      'p.id as publicationId',
      'i.id as interpretationId',
      'i.state as interpretationState',
      'r.id as runId',
      'r.attempt',
      'r.enrollment_id as enrollmentId',
      sql<string | null>`case when r.local_date is null then null else to_char(r.local_date, 'YYYY-MM-DD') end`.as('localDate'),
      'r.acquisition_origin as origin',
      'r.scope_id as runScopeId',
    ])
    .where('p.scope_id', '=', slot.scopeId)
    .where('p.scheduled_for', '=', slot.slotKey)
    .where('p.superseded_at', 'is', null)
    .executeTakeFirst();
}

function skippedResult(
  slot: { scopeId: string; enrollmentId: string | null; localDate: string | null; sourceKey: string },
  reasonCode: string,
): AttemptResult {
  return {
    scopeId: slot.scopeId,
    enrollmentId: slot.enrollmentId ?? '',
    localDate: slot.localDate ?? '',
    sourceKey: slot.sourceKey,
    runId: null,
    attempt: null,
    status: 'skipped',
    reasonCode,
    interpretationId: null,
    publicationId: null,
  };
}

async function collectSlot(
  session: WriterSession,
  ctx: DailyContext,
  runtime: CollectionRuntime,
  slot: CalendarSlot,
  initialNow: Date,
): Promise<AttemptResult> {
  const origin = expectedOriginFor(ctx);
  const active = await findActivePublication(session.db, slot);
  if (active) {
    if (
      active.origin !== origin ||
      active.enrollmentId !== slot.enrollmentId ||
      active.localDate !== slot.localDate ||
      active.runScopeId !== slot.scopeId ||
      active.interpretationState !== 'accepted'
    ) {
      throw new DailyError('INTEGRITY_ERROR', 'active publication belongs to a mismatched enrollment or slot');
    }
    return {
      scopeId: slot.scopeId,
      enrollmentId: slot.enrollmentId,
      localDate: slot.localDate,
      sourceKey: slot.sourceKey,
      runId: active.runId,
      attempt: Number(active.attempt),
      status: 'already_published',
      reasonCode: 'ALREADY_PUBLISHED',
      interpretationId: active.interpretationId,
      publicationId: active.publicationId,
    };
  }
  const stop = await releaseStopTx(
    session.db,
    ctx.config.sources[slot.sourceKey]!,
    slot.boundaryVersion,
  );
  if (stop) return skippedResult(slot, stop);
  if (!slot.enabled) return skippedResult(slot, 'POLICY_DISABLED');
  const configBoundary = ctx.config.boundary(slot.sourceKey as ReviewedSourceKey);
  if (configBoundary.boundaryDigest !== slot.boundaryDigest) return skippedResult(slot, 'CONFIG_DRIFT');
  if (initialNow.getTime() < slot.opensAt.getTime()) return skippedResult(slot, 'PRE_OPEN');
  if (initialNow.getTime() >= slot.closesAt.getTime()) return skippedResult(slot, 'WINDOW_CLOSED');
  const existingRun = await session.db
    .selectFrom('run')
    .select(['id', 'attempt'])
    .where('scope_id', '=', slot.scopeId)
    .where('scheduled_for', '=', slot.slotKey)
    .where('acquisition_origin', '=', origin)
    .orderBy('attempt', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (existingRun) {
    return {
      ...skippedResult(slot, 'ALREADY_ATTEMPTED'),
      runId: existingRun.id,
      attempt: Number(existingRun.attempt),
    };
  }

  const boundary = slot.boundary as ReviewedBoundary;
  let openResult:
    | { kind: 'skip'; result: AttemptResult }
    | { kind: 'opened'; runId: string; attempt: number; startedAt: Date };
  try {
    openResult = await session.transaction(async (trx) => {
      const identity = await getLedgerIdentity(trx);
      if (identity.profile !== ctx.profile) {
        throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}'`);
      }
      await trx.selectFrom('scope').select('id').where('id', '=', slot.scopeId).forUpdate().executeTakeFirstOrThrow();
      const source = await trx
        .selectFrom('source')
        .select(['id', 'enabled'])
        .where('id', '=', slot.sourceId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (!source.enabled) {
        return { kind: 'skip', result: skippedResult(slot, 'POLICY_DISABLED') };
      }
      const activeTx = await findActivePublication(trx, slot);
      if (activeTx) {
        if (
          activeTx.origin !== origin ||
          activeTx.enrollmentId !== slot.enrollmentId ||
          activeTx.localDate !== slot.localDate ||
          activeTx.runScopeId !== slot.scopeId ||
          activeTx.interpretationState !== 'accepted'
        ) {
          throw new DailyError('INTEGRITY_ERROR', 'active publication belongs to a mismatched enrollment or slot');
        }
        return {
          kind: 'skip',
          result: {
            scopeId: slot.scopeId,
            enrollmentId: slot.enrollmentId,
            localDate: slot.localDate,
            sourceKey: slot.sourceKey,
            runId: activeTx.runId,
            attempt: Number(activeTx.attempt),
            status: 'already_published',
            reasonCode: 'ALREADY_PUBLISHED',
            interpretationId: activeTx.interpretationId,
            publicationId: activeTx.publicationId,
          },
        };
      }
      const enrollment = await trx
        .selectFrom('daily_enrollment')
        .select([
          'scope_id',
          'boundary_digest',
          'timezone',
          'policy_id',
          sql<string>`to_char(starts_on, 'YYYY-MM-DD')`.as('starts_on'),
          sql<string | null>`case when ends_before is null then null else to_char(ends_before, 'YYYY-MM-DD') end`.as('ends_before'),
        ])
        .where('id', '=', slot.enrollmentId)
        .executeTakeFirst();
      if (
        !enrollment ||
        enrollment.scope_id !== slot.scopeId ||
        enrollment.boundary_digest !== slot.boundaryDigest ||
        enrollment.timezone !== slot.timezone ||
        enrollment.policy_id !== slot.policyId ||
        enrollment.starts_on > slot.localDate ||
        (enrollment.ends_before !== null && enrollment.ends_before <= slot.localDate)
      ) {
        throw new DailyError('CALENDAR_INVALID', 'enrollment no longer covers the selected local date');
      }
      const configNow = ctx.config.boundary(slot.sourceKey as ReviewedSourceKey);
      if (configNow.boundaryDigest !== slot.boundaryDigest) {
        throw new DailyError('CONFIG_DRIFT', 'reviewed boundary changed before opening');
      }
      const existingTx = await trx
        .selectFrom('run')
        .select(['id', 'attempt'])
        .where('scope_id', '=', slot.scopeId)
        .where('scheduled_for', '=', slot.slotKey)
        .where('acquisition_origin', '=', origin)
        .orderBy('attempt', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      if (existingTx) {
        return {
          kind: 'skip',
          result: {
            ...skippedResult(slot, 'ALREADY_ATTEMPTED'),
            runId: existingTx.id,
            attempt: Number(existingTx.attempt),
          },
        };
      }
      const nowOpen = await ctx.clock.wall();
      if (nowOpen.getTime() < slot.opensAt.getTime()) {
        return { kind: 'skip', result: skippedResult(slot, 'PRE_OPEN') };
      }
      if (nowOpen.getTime() >= slot.closesAt.getTime()) {
        return { kind: 'skip', result: skippedResult(slot, 'WINDOW_CLOSED') };
      }
      const maxRow = await sql<{ next_attempt: number }>`
        select coalesce(max(attempt), 0)::int + 1 as next_attempt from run
        where scope_id = ${slot.scopeId}::bigint
          and scheduled_for = ${slot.slotKey.toISOString()}::timestamptz
      `.execute(trx);
      const attempt = Number(maxRow.rows[0]?.next_attempt ?? 1);
      const manifest = buildManifest(
        boundary,
        slot.boundaryDigest,
        { opensAt: slot.opensAt, closesAt: slot.closesAt, timezone: slot.timezone },
        null,
      );
      const inserted = await trx
        .insertInto('run')
        .values({
          scope_id: slot.scopeId,
          scheduled_for: slot.slotKey,
          attempt,
          policy_id: slot.policyId,
          status: 'running',
          started_at: nowOpen,
          finished_at: null,
          manifest: manifest as unknown as never,
          stats: {},
          acquisition_origin: origin,
          enrollment_id: slot.enrollmentId,
          local_date: slot.localDate,
          acquisition_completed_at: null,
          reason_code: null,
          retryable: false,
        })
        .returning(['id', 'attempt', 'started_at'])
        .executeTakeFirstOrThrow();
      return {
        kind: 'opened',
        runId: inserted.id,
        attempt: Number(inserted.attempt),
        startedAt: new Date(inserted.started_at),
      };
    });
  } catch (error) {
    if (error instanceof SessionError) throw error;
    if (
      error instanceof Error &&
      (error.message.includes('invalid daily start or slot') ||
        error.message.includes('invalid daily attempt transition'))
    ) {
      return skippedResult(slot, 'WINDOW_CLOSED');
    }
    throw error;
  }
  if (openResult.kind === 'skip') return openResult.result;
  ctx.onCollecting?.(slot.sourceKey);
  return executeDailyRun(session, ctx, runtime, {
    slot,
    boundary,
    boundaryDigest: slot.boundaryDigest,
    runId: openResult.runId,
    attempt: openResult.attempt,
    startedAt: openResult.startedAt,
    initialNow,
  });
}

export async function collectDailyCurrentDay(
  session: WriterSession,
  ctx: DailyContext,
  runtime: CollectionRuntime,
): Promise<CollectionResult> {
  await assertLivePreconditions(session, ctx);
  const recovered = await recoverStaleDailyAttempts(session, ctx);
  await expireUnknownDispatchLocks(session, ctx);
  const now = await ctx.clock.wall();
  const marketDay = await localDateAt(session.db, ctx.config.market.tz, now);
  const to = addDaysIso(marketDay, 1);
  const slots = await listExpectedSlots(session.db, {
    from: marketDay,
    to,
    asOf: now,
    sourceKey: null,
    marketKey: ctx.config.market.key,
  });
  const results: AttemptResult[] = [];
  for (const slot of slots) {
    if (!ctx.config.sources[slot.sourceKey as ReviewedSourceKey]) continue;
    results.push(await collectSlot(session, ctx, runtime, slot, now));
  }
  const status = results.some((result) =>
    ['failed', 'quarantined', 'review_required'].includes(result.status),
  )
    ? 'partial'
    : 'ok';
  return { status, ledgerId: session.ledgerId, results, recovered };
}

export async function retryFailedDailyRun(
  session: WriterSession,
  ctx: DailyContext,
  runtime: CollectionRuntime,
  input: {
    runId: string;
    cooldownOverride?: { actor: string; reason: string };
  },
): Promise<AttemptResult> {
  const priorRunId = input.runId;
  if (!/^[1-9]\d{0,18}$/.test(priorRunId)) {
    throw new DailyError('INVALID_USAGE', '--run-id must be a canonical positive decimal bigint ID');
  }
  await assertLivePreconditions(session, ctx);
  await recoverStaleDailyAttempts(session, ctx);
  await expireUnknownDispatchLocks(session, ctx);
  const origin = expectedOriginFor(ctx);
  const now = await ctx.clock.wall();
  const prior = await session.db
    .selectFrom('run as r')
    .innerJoin('daily_enrollment as e', 'e.id', 'r.enrollment_id')
    .innerJoin('scope as s', 's.id', 'r.scope_id')
    .innerJoin('source as src', 'src.id', 's.source_id')
    .select([
      'r.id as runId',
      'r.scope_id as scopeId',
      'r.scheduled_for as scheduledFor',
      'r.status',
      'r.reason_code as reasonCode',
      'r.retryable',
      'r.enrollment_id as enrollmentId',
      sql<string | null>`case when r.local_date is null then null else to_char(r.local_date, 'YYYY-MM-DD') end`.as('localDate'),
      'r.policy_id as policyId',
      'e.policy_id as enrollmentPolicyId',
      'e.scope_id as enrollmentScopeId',
      sql<string>`to_char(e.starts_on, 'YYYY-MM-DD')`.as('startsOn'),
      sql<string | null>`case when e.ends_before is null then null else to_char(e.ends_before, 'YYYY-MM-DD') end`.as('endsBefore'),
      'e.timezone',
      'e.boundary_digest as boundaryDigest',
      'e.boundary',
      'src.id as sourceId',
      'src.key as sourceKey',
      'src.enabled as sourceEnabled',
    ])
    .where('r.id', '=', priorRunId)
    .executeTakeFirst();
  if (!prior) throw new DailyError('NOT_FOUND', `run not found: ${priorRunId}`);
  if (prior.status !== 'failed') return skippedResult({ ...prior, sourceKey: prior.sourceKey, localDate: prior.localDate ?? '' }, 'RETRY_INELIGIBLE');
  const latest = await session.db
    .selectFrom('run')
    .select(['id', 'status'])
    .where('scope_id', '=', prior.scopeId)
    .where('scheduled_for', '=', prior.scheduledFor)
    .where('acquisition_origin', '=', origin)
    .orderBy('attempt', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!latest || latest.id !== priorRunId) return skippedResult({ ...prior, localDate: prior.localDate ?? '' }, 'RETRY_INELIGIBLE');
  const active = await session.db
    .selectFrom('publication')
    .select('id')
    .where('scope_id', '=', prior.scopeId)
    .where('scheduled_for', '=', prior.scheduledFor)
    .where('superseded_at', 'is', null)
    .executeTakeFirst();
  if (active) return skippedResult({ ...prior, localDate: prior.localDate ?? '' }, 'RETRY_INELIGIBLE');
  const blockingAttempt = await session.db
    .selectFrom('run')
    .select('id')
    .where('scope_id', '=', prior.scopeId)
    .where('scheduled_for', '=', prior.scheduledFor)
    .where('acquisition_origin', '=', origin)
    .where('status', 'in', ['completed', 'quarantined'])
    .executeTakeFirst();
  if (blockingAttempt) return skippedResult({ ...prior, localDate: prior.localDate ?? '' }, 'RETRY_INELIGIBLE');

  let clearedInterruption = false;
  const cooldownOverride = input.cooldownOverride;
  if (!prior.retryable) {
    if (prior.reasonCode === 'INTERRUPTED') {
      const clear = await sql<{ ok: boolean }>`
        select exists(
          select 1 from ledger_decision d
          cross join lateral jsonb_array_elements_text(coalesce(d.detail->'linkedReservationIds', '[]'::jsonb)) lid
          join dispatch_event ev on ev.id = lid::bigint
          where d.action = 'origin_clear' and ev.run_id = ${priorRunId}::bigint and ev.outcome = 'unknown'
        ) as ok
      `.execute(session.db);
      clearedInterruption = clear.rows[0]?.ok === true;
    }
    if (!clearedInterruption && !(cooldownOverride && prior.reasonCode === 'HTTP_429')) {
      return skippedResult({ ...prior, localDate: prior.localDate ?? '' }, 'RETRY_INELIGIBLE');
    }
  }
  const priorLocalDate = prior.localDate;
  const priorEnrollmentId = prior.enrollmentId;
  if (
    priorLocalDate === null ||
    priorEnrollmentId === null ||
    prior.enrollmentScopeId !== prior.scopeId ||
    prior.enrollmentPolicyId !== prior.policyId ||
    prior.startsOn > priorLocalDate ||
    (prior.endsBefore !== null && prior.endsBefore <= priorLocalDate)
  ) {
    return skippedResult({ ...prior, localDate: priorLocalDate ?? '' }, 'RETRY_INELIGIBLE');
  }
  const sourceKey = prior.sourceKey as ReviewedSourceKey;
  const configBoundary = ctx.config.boundary(sourceKey);
  if (configBoundary.boundaryDigest !== prior.boundaryDigest) {
    return skippedResult({ ...prior, localDate: priorLocalDate }, 'CONFIG_DRIFT');
  }
  if (!prior.sourceEnabled) return skippedResult({ ...prior, localDate: priorLocalDate }, 'POLICY_DISABLED');
  const today = await localDateAt(session.db, prior.timezone, now);
  if (today !== priorLocalDate) return skippedResult({ ...prior, localDate: priorLocalDate }, 'RETRY_INELIGIBLE');
  const geometry = await slotGeometry(session.db, priorEnrollmentId, priorLocalDate);
  if (geometry.slotKey.getTime() !== new Date(prior.scheduledFor).getTime()) {
    return skippedResult({ ...prior, localDate: priorLocalDate }, 'RETRY_INELIGIBLE');
  }
  if (now.getTime() < geometry.opensAt.getTime()) return skippedResult({ ...prior, localDate: priorLocalDate }, 'PRE_OPEN');
  if (now.getTime() >= geometry.closesAt.getTime()) return skippedResult({ ...prior, localDate: priorLocalDate }, 'WINDOW_CLOSED');
  const boundary = prior.boundary as ReviewedBoundary;
  const policy = boundary.policy.safety;
  const expected = boundary.expectedRequests;
  const origins = [...new Set(expected.map((request) => request.origin))];
  if (cooldownOverride) {
    if (prior.reasonCode !== 'HTTP_429' || prior.retryable) {
      return skippedResult({ ...prior, localDate: priorLocalDate }, 'RETRY_INELIGIBLE');
    }
    const actor = cooldownOverride.actor.trim();
    const reason = cooldownOverride.reason.trim();
    if (!actor || !reason) throw new DailyError('INVALID_USAGE', 'cooldown override needs actor and reason');
    const overrideOrigin = new URL(ctx.config.sources[sourceKey]!.homepage).origin;
    if (!origins.includes(overrideOrigin)) throw new DailyError('CONFIG_DRIFT', 'override origin is not reviewed');
    await session.transaction(async (trx) => {
      const safety = await sql<{ next_allowed_text: string | null }>`
        select case when next_allowed_at = '-infinity'::timestamptz then null
               else to_char(next_allowed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end as next_allowed_text
        from origin_safety where origin = ${overrideOrigin} for update
      `.execute(trx);
      await sql`
        update origin_safety
        set next_allowed_at = '-infinity'::timestamptz, updated_at = ${now}
        where origin = ${overrideOrigin}
      `.execute(trx);
      await trx
        .insertInto('ledger_decision')
        .values({
          action: 'policy_change',
          actor,
          reason,
          decided_at: now,
          source_id: prior.sourceId,
          enrollment_id: priorEnrollmentId,
          prior_interpretation_id: null,
          new_interpretation_id: null,
          prior_publication_id: null,
          new_publication_id: null,
          expected_publication_id: null,
          detail: {
            kind: 'owner_authorized_cooldown_override',
            origin: overrideOrigin,
            runId: priorRunId,
            priorNextAllowedAt: safety.rows[0]?.next_allowed_text ?? null,
          },
        })
        .executeTakeFirstOrThrow();
    });
  }
  for (const requestOrigin of origins) {
    const groupCount = expected.filter((request) => request.origin === requestOrigin).length;
    const pre = await preflightOrigin(session, ctx, {
      origin: requestOrigin,
      remainingCount: groupCount,
      closingAt: geometry.closesAt,
      now,
      policy,
    });
    if (!pre.allowed) {
      return skippedResult({ ...prior, localDate: priorLocalDate }, pre.reasonCode ?? 'WINDOW_INSUFFICIENT');
    }
  }
  const slot: CalendarSlot = {
    enrollmentId: priorEnrollmentId,
    scopeId: prior.scopeId,
    policyId: prior.policyId ?? '',
    timezone: prior.timezone,
    boundaryDigest: prior.boundaryDigest,
    boundary: prior.boundary,
    localDate: priorLocalDate,
    slotKey: geometry.slotKey,
    opensAt: geometry.opensAt,
    closesAt: geometry.closesAt,
    sourceId: prior.sourceId,
    sourceKey,
    enabled: prior.sourceEnabled,
    windowState: 'open',
  };
  let openResult:
    | { kind: 'skip'; result: AttemptResult }
    | { kind: 'opened'; runId: string; attempt: number; startedAt: Date };
  try {
    openResult = await session.transaction(async (trx) => {
      const identity = await getLedgerIdentity(trx);
      if (identity.profile !== ctx.profile) {
        throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}'`);
      }
      await trx.selectFrom('scope').select('id').where('id', '=', slot.scopeId).forUpdate().executeTakeFirstOrThrow();
      const source = await trx
        .selectFrom('source')
        .select(['id', 'enabled'])
        .where('id', '=', slot.sourceId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (!source.enabled) return { kind: 'skip', result: skippedResult(slot, 'POLICY_DISABLED') };
      const activeTx = await findActivePublication(trx, slot);
      if (activeTx) return { kind: 'skip', result: skippedResult(slot, 'RETRY_INELIGIBLE') };
      const priorTx = await trx
        .selectFrom('run')
        .select(['status', 'retryable'])
        .where('id', '=', priorRunId)
        .executeTakeFirst();
      if (!priorTx || priorTx.status !== 'failed') {
        return { kind: 'skip', result: skippedResult(slot, 'RETRY_INELIGIBLE') };
      }
      const blockingTx = await trx
        .selectFrom('run')
        .select('id')
        .where('scope_id', '=', slot.scopeId)
        .where('scheduled_for', '=', slot.slotKey)
        .where('acquisition_origin', '=', origin)
        .where('status', 'in', ['completed', 'quarantined'])
        .executeTakeFirst();
      if (blockingTx) return { kind: 'skip', result: skippedResult(slot, 'RETRY_INELIGIBLE') };
      const nowOpen = await ctx.clock.wall();
      if (nowOpen.getTime() < slot.opensAt.getTime()) {
        return { kind: 'skip', result: skippedResult(slot, 'PRE_OPEN') };
      }
      if (nowOpen.getTime() >= slot.closesAt.getTime()) {
        return { kind: 'skip', result: skippedResult(slot, 'WINDOW_CLOSED') };
      }
      const maxRow = await sql<{ next_attempt: number }>`
        select coalesce(max(attempt), 0)::int + 1 as next_attempt from run
        where scope_id = ${slot.scopeId}::bigint
          and scheduled_for = ${slot.slotKey.toISOString()}::timestamptz
      `.execute(trx);
      const attempt = Number(maxRow.rows[0]?.next_attempt ?? 1);
      const manifest = buildManifest(
        boundary,
        slot.boundaryDigest,
        { opensAt: slot.opensAt, closesAt: slot.closesAt, timezone: slot.timezone },
        priorRunId,
      );
      const inserted = await trx
        .insertInto('run')
        .values({
          scope_id: slot.scopeId,
          scheduled_for: slot.slotKey,
          attempt,
          policy_id: slot.policyId,
          status: 'running',
          started_at: nowOpen,
          finished_at: null,
          manifest: manifest as unknown as never,
          stats: {},
          acquisition_origin: origin,
          enrollment_id: slot.enrollmentId,
          local_date: slot.localDate,
          acquisition_completed_at: null,
          reason_code: null,
          retryable: false,
        })
        .returning(['id', 'attempt', 'started_at'])
        .executeTakeFirstOrThrow();
      return {
        kind: 'opened',
        runId: inserted.id,
        attempt: Number(inserted.attempt),
        startedAt: new Date(inserted.started_at),
      };
    });
  } catch (error) {
    if (error instanceof SessionError) throw error;
    if (
      error instanceof Error &&
      (error.message.includes('invalid daily start or slot') ||
        error.message.includes('invalid daily attempt transition'))
    ) {
      return skippedResult({ ...prior, localDate: priorLocalDate }, 'WINDOW_CLOSED');
    }
    throw error;
  }
  if (openResult.kind === 'skip') return openResult.result;
  ctx.onCollecting?.(sourceKey);
  return executeDailyRun(session, ctx, runtime, {
    slot,
    boundary,
    boundaryDigest: slot.boundaryDigest,
    runId: openResult.runId,
    attempt: openResult.attempt,
    startedAt: openResult.startedAt,
    initialNow: now,
  });
}
