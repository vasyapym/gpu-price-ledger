import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';
import { DailyError } from './errors.js';

export interface CalendarSlot {
  enrollmentId: string;
  scopeId: string;
  policyId: string;
  timezone: string;
  boundaryDigest: string;
  boundary: unknown;
  localDate: string;
  slotKey: Date;
  opensAt: Date;
  closesAt: Date;
  sourceId: string;
  sourceKey: string;
  enabled: boolean;
  windowState: 'scheduled' | 'open' | 'closed';
}

export function parseIsoDateStrict(value: string, label = 'date'): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new DailyError('INVALID_DATE', `${label} must be YYYY-MM-DD`);
  }
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new DailyError('INVALID_DATE', `${label} is not a valid calendar date`);
  }
  return value;
}

export function addDaysIso(value: string, days: number): string {
  const parsed = parseIsoDateStrict(value);
  const [year, month, day] = parsed.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function daysBetweenIso(from: string, to: string): number {
  const [fy, fm, fd] = parseIsoDateStrict(from).split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = parseIsoDateStrict(to).split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

export function assertBoundedRange(from: string, to: string): void {
  parseIsoDateStrict(from, 'from');
  parseIsoDateStrict(to, 'to');
  const span = daysBetweenIso(from, to);
  if (span <= 0) throw new DailyError('INVALID_RANGE', '--to must be later than --from (exclusive end)');
  if (span > 366) throw new DailyError('INVALID_RANGE', 'calendar range cannot exceed 366 dates');
}

export async function localDateAt(db: Executor, timezone: string, instant: Date): Promise<string> {
  const result = await sql<{ day: string }>`
    select to_char((${instant.toISOString()}::timestamptz at time zone ${timezone})::date, 'YYYY-MM-DD') as day
  `.execute(db);
  const day = result.rows[0]?.day;
  if (!day) throw new DailyError('CALENDAR_INVALID', 'could not resolve local date');
  return parseIsoDateStrict(day, 'local date');
}

export interface SlotGeometry {
  localDate: string;
  slotKey: Date;
  opensAt: Date;
  closesAt: Date;
  timezone: string;
}

export async function slotGeometry(
  db: Executor,
  enrollmentId: string,
  localDate: string,
): Promise<SlotGeometry> {
  parseIsoDateStrict(localDate, 'local date');
  const result = await sql<{
    timezone: string;
    slot_key: Date;
    opens_at: Date;
    closes_at: Date;
  }>`
    select timezone,
      to_char(${localDate}::date, 'YYYY-MM-DD') as ignored,
      (${localDate}::date::timestamp at time zone timezone) as slot_key,
      ((${localDate}::date + opens_local)::timestamp at time zone timezone) as opens_at,
      ((${localDate}::date + 1)::timestamp at time zone timezone) as closes_at
    from daily_enrollment where id = ${enrollmentId}::bigint
  `.execute(db);
  const row = result.rows[0];
  if (!row) throw new DailyError('NOT_ENROLLED', `enrollment not found: ${enrollmentId}`);
  const slotKey = new Date(row.slot_key);
  const opensAt = new Date(row.opens_at);
  const closesAt = new Date(row.closes_at);
  // Validate reviewed zone/date round-trip and civil geometry.
  const check = await sql<{ slot_back: string | null; open_back: string | null; valid: boolean }>`
    select
      to_char(((${slotKey.toISOString()}::timestamptz) at time zone ${row.timezone}), 'YYYY-MM-DD"T"HH24:MI:SS.MS') as slot_back,
      to_char(((${opensAt.toISOString()}::timestamptz) at time zone ${row.timezone}), 'YYYY-MM-DD"T"HH24:MI:SS.MS') as open_back,
      ((${opensAt.toISOString()}::timestamptz) >= (${slotKey.toISOString()}::timestamptz)
        and (${opensAt.toISOString()}::timestamptz) < (${closesAt.toISOString()}::timestamptz)
        and (${closesAt.toISOString()}::timestamptz) > (${slotKey.toISOString()}::timestamptz)
        and (${slotKey.toISOString()}::timestamptz) < (${closesAt.toISOString()}::timestamptz)) as valid
  `.execute(db);
  const c = check.rows[0];
  if (!c) throw new DailyError('CALENDAR_INVALID', 'calendar validation failed');
  const expectedSlotLocal = `${localDate}T00:00:00.000`;
  const expectedOpenLocal = `${localDate}T09:00:00.000`;
  if (c.valid !== true || c.slot_back !== expectedSlotLocal || c.open_back !== expectedOpenLocal) {
    throw new DailyError('CALENDAR_INVALID', `invalid calendar conversion for ${localDate} in ${row.timezone}`);
  }
  return { localDate, slotKey, opensAt, closesAt, timezone: row.timezone };
}

export async function listExpectedSlots(
  db: Executor,
  input: { from: string; to: string; asOf: Date; sourceKey?: string | null },
): Promise<CalendarSlot[]> {
  assertBoundedRange(input.from, input.to);
  const sourceKey = input.sourceKey ?? null;
  const result = await sql<{
    enrollment_id: string;
    scope_id: string;
    policy_id: string;
    timezone: string;
    boundary_digest: string;
    boundary: unknown;
    local_date: string;
    slot_key: Date;
    opens_at: Date;
    closes_at: Date;
    source_id: string;
    source_key: string;
    enabled: boolean;
    window_state: 'scheduled' | 'open' | 'closed';
  }>`
    with bounds as (select ${input.from}::date lo, ${input.to}::date hi, ${input.asOf.toISOString()}::timestamptz at_time),
    spans as (
      select e.*, greatest(e.starts_on, b.lo) lo, least(coalesce(e.ends_before, b.hi), b.hi) hi, b.at_time
      from daily_enrollment e cross join bounds b
      where e.starts_on < b.hi and (e.ends_before is null or e.ends_before > b.lo)
    ),
    days as (
      select e.*, e.lo + g.n as d from spans e
      cross join lateral generate_series(0, (e.hi - e.lo) - 1) as g(n)
    ),
    slots as (
      select d.*, d.d::timestamp at time zone d.timezone as slot_key,
        (d.d + d.opens_local) at time zone d.timezone as opens_at,
        (d.d + 1)::timestamp at time zone d.timezone as closes_at
      from days d
    )
    select x.id::text as enrollment_id, x.scope_id::text, x.policy_id::text, x.timezone,
      x.boundary_digest, x.boundary,
      to_char(x.d, 'YYYY-MM-DD') as local_date,
      x.slot_key, x.opens_at, x.closes_at,
      s.source_id::text, src.key as source_key, src.enabled,
      case when x.at_time < x.opens_at then 'scheduled'
           when x.at_time < x.closes_at then 'open'
           else 'closed' end as window_state
    from slots x
    join scope s on s.id = x.scope_id
    join source src on src.id = s.source_id
    left join market m on m.id = s.market_id
    where (${sourceKey}::text is null or src.key = ${sourceKey}::text)
    order by x.d, src.key, x.id
  `.execute(db);
  return result.rows.map((row) => ({
    enrollmentId: row.enrollment_id,
    scopeId: row.scope_id,
    policyId: row.policy_id,
    timezone: row.timezone,
    boundaryDigest: row.boundary_digest,
    boundary: row.boundary,
    localDate: row.local_date,
    slotKey: new Date(row.slot_key),
    opensAt: new Date(row.opens_at),
    closesAt: new Date(row.closes_at),
    sourceId: row.source_id,
    sourceKey: row.source_key,
    enabled: row.enabled,
    windowState: row.window_state,
  }));
}

export async function currentLocalDateForTimezone(db: Executor, timezone: string): Promise<string> {
  const result = await sql<{ day: string }>`
    select to_char((clock_timestamp() at time zone ${timezone})::date, 'YYYY-MM-DD') as day
  `.execute(db);
  const day = result.rows[0]?.day;
  if (!day) throw new DailyError('CALENDAR_INVALID', 'could not resolve current local date');
  return parseIsoDateStrict(day, 'current local date');
}

export interface AttemptStatusRow {
  runId: string;
  attempt: number;
  status: string;
  reasonCode: string | null;
  retryable: boolean;
  startedAt: string;
  acquisitionCompletedAt: string | null;
  finishedAt: string | null;
  initialInterpretationId: string | null;
  initialInterpretationState: string | null;
  initialPublicationId: string | null;
  initialPublishedAt: string | null;
  stats: unknown;
}

export interface SuspensionInterval {
  from: string;
  to: string;
}

export interface CalendarStatusRow {
  enrollmentId: string;
  scopeId: string;
  sourceKey: string;
  policyId: string;
  localDate: string;
  slotKey: string;
  opensAt: string;
  closesAt: string;
  timezone: string;
  boundaryDigest: string;
  windowState: 'scheduled' | 'open' | 'closed';
  enabledNow: boolean;
  derivedState:
    | 'scheduled'
    | 'due_unattempted'
    | 'closed_gap'
    | 'running'
    | 'failed'
    | 'quarantined'
    | 'review_required'
    | 'rejected'
    | 'accepted'
    | 'published';
  suspensionIntervals: SuspensionInterval[];
  suspensionKind: 'none' | 'partial' | 'full';
  policyHistoryInconsistent: boolean;
  acquisitionComplete: boolean;
  originalRunOutcome: {
    runId: string;
    status: string;
    reasonCode: string | null;
    retryable: boolean;
    acquisitionCompletedAt: string | null;
    finishedAt: string | null;
  } | null;
  originalInterpretationState: string | null;
  initialPublicationAt: string | null;
  effectivePublicationId: string | null;
  effectiveInterpretationId: string | null;
  effectivePublishedAt: string | null;
  approvedLater: boolean;
  corrected: boolean;
  retryableAtFailure: boolean;
  attempts: AttemptStatusRow[];
}

interface SourceDecisionRow {
  source_id: string;
  action: string;
  decided_at: Date;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function getDailyStatus(
  db: Db | Executor,
  input: {
    origin: 'live_http' | 'simulation';
    from: string;
    to: string;
    asOf: Date;
    sourceKey?: string | null;
  },
): Promise<CalendarStatusRow[]> {
  const slots = await listExpectedSlots(db, {
    from: input.from,
    to: input.to,
    asOf: input.asOf,
    sourceKey: input.sourceKey ?? null,
  });
  if (slots.length === 0) return [];

  const sourceIds = [...new Set(slots.map((slot) => slot.sourceId))];
  const decisionRows: SourceDecisionRow[] = [];
  for (const sourceId of sourceIds) {
    const rows = await sql<{ source_id: string; action: string; decided_at: Date }>`
      select source_id::text, action, decided_at
      from ledger_decision
      where source_id = ${sourceId}::bigint and action in ('disable','enable') and decided_at <= ${input.asOf.toISOString()}::timestamptz
      order by decided_at, id
    `.execute(db);
    decisionRows.push(...rows.rows);
  }
  const decisionsBySource = new Map<string, SourceDecisionRow[]>();
  for (const row of decisionRows) {
    const list = decisionsBySource.get(row.source_id) ?? [];
    list.push(row);
    decisionsBySource.set(row.source_id, list);
  }

  const rows: CalendarStatusRow[] = [];
  for (const slot of slots) {
    const attemptsResult = await sql<{
      run_id: string;
      attempt: number;
      status: string;
      reason_code: string | null;
      retryable: boolean;
      started_at: Date;
      acquisition_completed_at: Date | null;
      finished_at: Date | null;
      initial_interpretation_id: string | null;
      initial_interpretation_state: string | null;
      initial_publication_id: string | null;
      initial_published_at: Date | null;
      stats: unknown;
    }>`
      select r.id::text as run_id, r.attempt, r.status, r.reason_code, r.retryable,
        r.started_at, r.acquisition_completed_at, r.finished_at,
        root.id::text as initial_interpretation_id, root.state as initial_interpretation_state,
        first_pub.id::text as initial_publication_id, first_pub.published_at as initial_published_at,
        r.stats
      from run r
      left join lateral (
        select i.id, i.state from interpretation i
        where i.run_id = r.id and i.supersedes_id is null order by i.id limit 1
      ) root on true
      left join lateral (
        select p.id, p.published_at from publication p
        where p.interpretation_id = root.id order by p.id limit 1
      ) first_pub on true
      where r.enrollment_id = ${slot.enrollmentId}::bigint
        and r.local_date = ${slot.localDate}::date
        and r.scope_id = ${slot.scopeId}::bigint
        and r.scheduled_for = ${slot.slotKey.toISOString()}::timestamptz
        and r.acquisition_origin = ${input.origin}
      order by r.attempt, r.id
    `.execute(db);
    const attempts: AttemptStatusRow[] = attemptsResult.rows.map((row) => ({
      runId: row.run_id,
      attempt: Number(row.attempt),
      status: row.status,
      reasonCode: row.reason_code,
      retryable: row.retryable,
      startedAt: new Date(row.started_at).toISOString(),
      acquisitionCompletedAt: toIso(row.acquisition_completed_at),
      finishedAt: toIso(row.finished_at),
      initialInterpretationId: row.initial_interpretation_id,
      initialInterpretationState: row.initial_interpretation_state,
      initialPublicationId: row.initial_publication_id,
      initialPublishedAt: toIso(row.initial_published_at),
      stats: row.stats,
    }));

    const activeResult = await sql<{
      publication_id: string;
      interpretation_id: string;
      published_at: Date;
      interpretation_state: string;
    }>`
      select p.id::text as publication_id, p.interpretation_id::text, p.published_at, i.state as interpretation_state
      from publication p
      join interpretation i on i.id = p.interpretation_id
      join run r on r.id = i.run_id
      where p.scope_id = ${slot.scopeId}::bigint
        and p.scheduled_for = ${slot.slotKey.toISOString()}::timestamptz
        and p.superseded_at is null
        and i.state = 'accepted'
        and r.acquisition_origin = ${input.origin}
        and r.enrollment_id = ${slot.enrollmentId}::bigint
        and r.local_date = ${slot.localDate}::date
      limit 1
    `.execute(db);
    const active = activeResult.rows[0];

    const correctionRows = await sql<{ count: number }>`
      select count(*)::int as count
      from ledger_decision d
      where d.action = 'correct'
        and (d.prior_interpretation_id in (
          select i.id from interpretation i join run r on r.id = i.run_id
          where r.enrollment_id = ${slot.enrollmentId}::bigint and r.local_date = ${slot.localDate}::date
            and r.acquisition_origin = ${input.origin}
        ) or d.new_interpretation_id in (
          select i.id from interpretation i join run r on r.id = i.run_id
          where r.enrollment_id = ${slot.enrollmentId}::bigint and r.local_date = ${slot.localDate}::date
            and r.acquisition_origin = ${input.origin}
        ))
    `.execute(db);
    const correctionCount = Number(correctionRows.rows[0]?.count ?? 0);

    // Suspension transitions: only disable rows create [disable, next_transition) intervals.
    const transitions = decisionsBySource.get(slot.sourceId) ?? [];
    const intervals: SuspensionInterval[] = [];
    for (let index = 0; index < transitions.length; index += 1) {
      const current = transitions[index]!;
      if (current.action !== 'disable') continue;
      const next = transitions[index + 1];
      const startMs = Math.max(new Date(current.decided_at).getTime(), slot.opensAt.getTime());
      const endCandidateMs = Math.min(
        next ? new Date(next.decided_at).getTime() : input.asOf.getTime(),
        input.asOf.getTime(),
        slot.closesAt.getTime(),
      );
      if (startMs < endCandidateMs) {
        intervals.push({
          from: new Date(startMs).toISOString(),
          to: new Date(endCandidateMs).toISOString(),
        });
      }
    }
    const latestTransition = transitions[transitions.length - 1];
    const policyHistoryInconsistent =
      latestTransition !== undefined &&
      ((latestTransition.action === 'disable' && slot.enabled) ||
        (latestTransition.action === 'enable' && !slot.enabled));
    const fullWindowCovered =
      slot.closesAt.getTime() <= input.asOf.getTime() &&
      intervals.some(
        (interval) =>
          new Date(interval.from).getTime() <= slot.opensAt.getTime() &&
          new Date(interval.to).getTime() >= slot.closesAt.getTime(),
      );
    const suspensionKind: 'none' | 'partial' | 'full' =
      intervals.length === 0 ? 'none' : fullWindowCovered ? 'full' : 'partial';

    const rejectionRows = await sql<{ count: number }>`
      select count(*)::int as count
      from ledger_decision d
      join interpretation i on i.id = d.prior_interpretation_id
      join run r on r.id = i.run_id
      where d.action = 'reject'
        and r.enrollment_id = ${slot.enrollmentId}::bigint
        and r.local_date = ${slot.localDate}::date
        and r.acquisition_origin = ${input.origin}
    `.execute(db);
    const rejected = Number(rejectionRows.rows[0]?.count ?? 0) > 0;
    const latestAttempt = attempts[attempts.length - 1] ?? null;
    const rootAttempt = attempts.find((attempt) => attempt.initialInterpretationId !== null) ?? null;
    const originalInterpretationState = rootAttempt?.initialInterpretationState ?? null;
    const initialPublicationAt = rootAttempt?.initialPublishedAt ?? null;
    const acquisitionComplete = attempts.some((attempt) => attempt.acquisitionCompletedAt !== null);
    let derivedState: CalendarStatusRow['derivedState'];
    if (!latestAttempt) {
      derivedState =
        slot.windowState === 'closed'
          ? 'closed_gap'
          : slot.windowState === 'open'
            ? 'due_unattempted'
            : 'scheduled';
    } else if (latestAttempt.status === 'running') {
      derivedState = 'running';
    } else if (latestAttempt.status === 'failed') {
      derivedState = 'failed';
    } else if (latestAttempt.status === 'quarantined') {
      derivedState = 'quarantined';
    } else if (originalInterpretationState === 'review_required' && rejected && !active) {
      derivedState = 'rejected';
    } else if (originalInterpretationState === 'review_required') {
      derivedState = 'review_required';
    } else if (active) {
      derivedState = 'published';
    } else if (originalInterpretationState === 'accepted') {
      derivedState = 'accepted';
    } else {
      derivedState = 'quarantined';
    }
    const approvedLater =
      originalInterpretationState === 'review_required' &&
      active !== undefined &&
      active.interpretation_id !== rootAttempt?.initialInterpretationId;
    rows.push({
      enrollmentId: slot.enrollmentId,
      scopeId: slot.scopeId,
      sourceKey: slot.sourceKey,
      policyId: slot.policyId,
      localDate: slot.localDate,
      slotKey: slot.slotKey.toISOString(),
      opensAt: slot.opensAt.toISOString(),
      closesAt: slot.closesAt.toISOString(),
      timezone: slot.timezone,
      boundaryDigest: slot.boundaryDigest,
      windowState: slot.windowState,
      enabledNow: slot.enabled,
      derivedState,
      suspensionIntervals: intervals,
      suspensionKind,
      policyHistoryInconsistent,
      acquisitionComplete,
      originalRunOutcome: latestAttempt
        ? {
            runId: latestAttempt.runId,
            status: latestAttempt.status,
            reasonCode: latestAttempt.reasonCode,
            retryable: latestAttempt.retryable,
            acquisitionCompletedAt: latestAttempt.acquisitionCompletedAt,
            finishedAt: latestAttempt.finishedAt,
          }
        : null,
      originalInterpretationState,
      initialPublicationAt,
      effectivePublicationId: active?.publication_id ?? null,
      effectiveInterpretationId: active?.interpretation_id ?? null,
      effectivePublishedAt: active ? toIso(active.published_at) : null,
      approvedLater,
      corrected: correctionCount > 0 || (originalInterpretationState === 'accepted' && active !== undefined && active.interpretation_id !== rootAttempt?.initialInterpretationId),
      retryableAtFailure: latestAttempt?.status === 'failed' && latestAttempt.retryable,
      attempts,
    });
  }
  return rows;
}

export interface ProposedSlot {
  sourceKey: string;
  localDate: string;
  state: 'NOT_ENROLLED_PREVIEW';
  boundaryDigest: null;
}

export async function buildProposedPreview(
  db: Executor,
  input: { from: string; to: string; proposedStart: string; sourceKeys: readonly string[] },
): Promise<ProposedSlot[]> {
  assertBoundedRange(input.from, input.to);
  const start = parseIsoDateStrict(input.proposedStart, 'proposed-start');
  const first = start > input.from ? start : input.from;
  if (first >= input.to) return [];
  const count = daysBetweenIso(first, input.to);
  const result = await sql<{ day: string }>`
    select to_char(${first}::date + g.n, 'YYYY-MM-DD') as day
    from generate_series(0, ${count - 1}) as g(n)
    order by g.n
  `.execute(db);
  const days = result.rows.map((row) => row.day);
  const proposed: ProposedSlot[] = [];
  for (const day of days) {
    for (const sourceKey of input.sourceKeys) {
      proposed.push({
        sourceKey,
        localDate: day,
        state: 'NOT_ENROLLED_PREVIEW',
        boundaryDigest: null,
      });
    }
  }
  return proposed;
}
