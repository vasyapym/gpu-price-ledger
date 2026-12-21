import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';
import { DailyError } from './errors.js';
import { loadDailyFacts, summarizeSlot } from './daily-facts.js';
import { withReadSnapshot } from './read-snapshot.js';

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
  marketKey?: string | undefined;
  storeName?: string | undefined;
  boundaryVersion?: number | undefined;
  adapterBuild?: string | undefined;
  rulesVersion?: string | undefined;
  catalogVersion?: string | undefined;
  expectedRequests?: number | undefined;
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
    opens_local: string;
    slot_key: Date;
    opens_at: Date;
    closes_at: Date;
  }>`
    select timezone,
      to_char(opens_local, 'HH24:MI:SS') as opens_local,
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
  const expectedOpenLocal = `${localDate}T${row.opens_local}.000`;
  if (c.valid !== true || c.slot_back !== expectedSlotLocal || c.open_back !== expectedOpenLocal) {
    throw new DailyError('CALENDAR_INVALID', `invalid calendar conversion for ${localDate} in ${row.timezone}`);
  }
  return { localDate, slotKey, opensAt, closesAt, timezone: row.timezone };
}

export async function listExpectedSlots(
  db: Executor,
  input: {
    from: string;
    to: string;
    asOf: Date;
    sourceKey?: string | null;
    marketKey?: string | null;
  },
): Promise<CalendarSlot[]> {
  assertBoundedRange(input.from, input.to);
  const sourceKey = input.sourceKey ?? null;
  const marketKey = input.marketKey ?? null;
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
    market_key: string | null;
    store_name: string;
    boundary_version: number;
    adapter_build: string;
    rules_version: string;
    catalog_version: string;
    expected_requests: number;
    market_timezone: string;
    opens_ok: boolean;
    geometry_ok: boolean;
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
           else 'closed' end as window_state,
      m.key as market_key, src.store_name,
      s.boundary_version, x.adapter_build, x.rules_version, x.catalog_version,
      coalesce(jsonb_array_length(x.boundary->'expectedRequests'), 0)::int as expected_requests,
      m.tz as market_timezone,
      (x.opens_local >= time '00:00' and x.opens_local < time '24:00') as opens_ok,
      (x.slot_key = (x.d::timestamp at time zone x.timezone)
        and x.closes_at = ((x.d + 1)::timestamp at time zone x.timezone)
        and x.opens_at >= x.slot_key
        and x.opens_at < x.closes_at
        and x.closes_at > x.slot_key) as geometry_ok
    from slots x
    join scope s on s.id = x.scope_id
    join source src on src.id = s.source_id
    join market m on m.id = s.market_id
    where (${sourceKey}::text is null or src.key = ${sourceKey}::text)
      and (${marketKey}::text is null or m.key = ${marketKey}::text)
    order by x.d, src.key, s.id, x.id
  `.execute(db);
  const slots: CalendarSlot[] = [];
  const seen = new Set<string>();
  for (const row of result.rows) {
    if (row.opens_ok !== true || row.geometry_ok !== true) {
      throw new DailyError('CALENDAR_INVALID', 'enrollment schedule is inconsistent');
    }
    const key = JSON.stringify([row.enrollment_id, row.scope_id, row.local_date, new Date(row.slot_key).toISOString()]);
    if (seen.has(key)) throw new DailyError('CALENDAR_INVALID', 'duplicate expected slot');
    seen.add(key);
    slots.push({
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
      marketKey: row.market_key ?? undefined,
      storeName: row.store_name,
      boundaryVersion: Number(row.boundary_version),
      adapterBuild: row.adapter_build,
      rulesVersion: row.rules_version,
      catalogVersion: row.catalog_version,
      expectedRequests: Number(row.expected_requests),
    });
  }
  return slots;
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
  db: Db,
  input: {
    origin: 'live_http' | 'simulation';
    from: string;
    to: string;
    asOf: Date;
    sourceKey?: string | null;
    marketKey?: string | null;
  },
): Promise<CalendarStatusRow[]> {
  return withReadSnapshot(db, (tx) => getDailyStatusInSnapshot(tx, input), { statementTimeoutMs: 8000 });
}

export async function getDailyStatusInSnapshot(
  tx: Executor,
  input: {
    origin: 'live_http' | 'simulation';
    from: string;
    to: string;
    asOf: Date;
    sourceKey?: string | null;
    marketKey?: string | null;
  },
): Promise<CalendarStatusRow[]> {
  const slots = await listExpectedSlots(tx, {
    from: input.from,
    to: input.to,
    asOf: input.asOf,
    sourceKey: input.sourceKey ?? null,
    marketKey: input.marketKey ?? null,
  });
  if (slots.length === 0) return [];
  const facts = await loadDailyFacts(tx, { slots, origin: input.origin, asOf: input.asOf });
  const rows: CalendarStatusRow[] = [];
  for (const group of facts.slots) {
    const summary = summarizeSlot(
      group,
      facts.policyTransitions,
      input.asOf,
      facts.originTransitions,
    );
    const slot = group.slot;
    const attempts: AttemptStatusRow[] = summary.attempts.map((attempt) => ({
      runId: attempt.runId,
      attempt: attempt.attempt,
      status: attempt.status,
      reasonCode: attempt.reasonCode,
      retryable: attempt.retryable,
      startedAt: attempt.startedAt.toISOString(),
      acquisitionCompletedAt: attempt.acquisitionCompletedAt
        ? attempt.acquisitionCompletedAt.toISOString()
        : null,
      finishedAt: attempt.finishedAt ? attempt.finishedAt.toISOString() : null,
      initialInterpretationId: attempt.initialInterpretationId,
      initialInterpretationState: attempt.initialInterpretationState,
      initialPublicationId: attempt.initialPublicationId,
      initialPublishedAt: attempt.initialPublishedAt ? attempt.initialPublishedAt.toISOString() : null,
      stats: attempt.stats,
    }));
    const latestAttempt = attempts[attempts.length - 1] ?? null;
    const rootAttempt = attempts.find((attempt) => attempt.initialInterpretationId !== null) ?? null;
    const originalInterpretationState = rootAttempt?.initialInterpretationState ?? null;
    const initialPublicationAt = rootAttempt?.initialPublishedAt ?? null;
    const activePublication = summary.acceptedPublication;
    const acquisitionComplete = summary.attempts.some(
      (attempt) => attempt.acquisitionCompletedAt !== null,
    );
    let derivedState: CalendarStatusRow['derivedState'];
    if (!latestAttempt) {
      derivedState =
        slot.windowState === 'closed'
          ? 'closed_gap'
          : slot.windowState === 'open'
            ? 'due_unattempted'
            : 'scheduled';
    } else if (activePublication) {
      derivedState = 'published';
    } else if (summary.effectiveDecision === 'rejected') {
      derivedState = 'rejected';
    } else if (summary.effectiveDecision === 'review-required') {
      derivedState = 'review_required';
    } else if (summary.effectiveDecision === 'quarantined') {
      derivedState = 'quarantined';
    } else if (summary.effectiveDecision === 'accepted') {
      derivedState = 'accepted';
    } else if (latestAttempt.status === 'running') {
      derivedState = 'running';
    } else if (latestAttempt.status === 'failed') {
      derivedState = 'failed';
    } else if (latestAttempt.status === 'quarantined') {
      derivedState = 'quarantined';
    } else {
      derivedState = 'quarantined';
    }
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
      suspensionIntervals: summary.policy.suspensionIntervals.map((interval) => ({
        from: interval.from.toISOString(),
        to: interval.to.toISOString(),
      })),
      suspensionKind: summary.policy.suspensionKind,
      policyHistoryInconsistent: summary.policy.policyHistoryInconsistent,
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
      effectivePublicationId: activePublication?.publicationId ?? null,
      effectiveInterpretationId: activePublication?.interpretationId ?? null,
      effectivePublishedAt: activePublication ? activePublication.publishedAt.toISOString() : null,
      approvedLater: summary.flags.approvedLater,
      corrected: summary.flags.corrected,
      retryableAtFailure:
        latestAttempt?.status === 'failed' && latestAttempt.retryable === true,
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
