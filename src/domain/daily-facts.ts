import { sql } from 'kysely';
import type { Executor } from './executor.js';
import { ReadError } from './read-errors.js';
import type { CalendarSlot } from './daily-calendar.js';
import { findSource, originFor } from '../sources/registry.js';

export interface Counters {
  reservations: number;
  outcomes: number;
  captured: number;
  transportErrors: number;
  httpErrors: number;
  blocked: number;
  invalidResponses: number;
  late: number;
  notSent: number;
  unknown: number;
  pendingReservations: number;
}

export interface ZeroCounters extends Counters {}

export function emptyCounters(): Counters {
  return {
    reservations: 0,
    outcomes: 0,
    captured: 0,
    transportErrors: 0,
    httpErrors: 0,
    blocked: 0,
    invalidResponses: 0,
    late: 0,
    notSent: 0,
    unknown: 0,
    pendingReservations: 0,
  };
}

export interface RunFact {
  runId: string;
  enrollmentId: string;
  scopeId: string;
  localDate: string;
  slotKey: Date;
  attempt: number;
  status: 'running' | 'completed' | 'failed' | 'quarantined';
  reasonCode: string | null;
  retryable: boolean;
  startedAt: Date;
  acquisitionCompletedAt: Date | null;
  finishedAt: Date | null;
  stats: unknown;
  opensAt: Date;
  closesAt: Date;
  completedInWindow: boolean;
}

export interface RevisionFact {
  id: string;
  runId: string;
  supersedesId: string | null;
  state: 'building' | 'accepted' | 'review_required' | 'quarantined' | 'failed';
  createdAt: Date;
  hardReasons: string[];
  holdReasons: string[];
}

export interface PublicationFact {
  id: string;
  scopeId: string;
  scheduledFor: Date;
  interpretationId: string;
  runId: string;
  publishedAt: Date;
  supersededAt: Date | null;
  deliveredInWindow?: boolean;
  beforeWindow?: boolean;
  beforeCompletion?: boolean;
}

export interface DecisionFact {
  id: string;
  action: 'approve' | 'reject' | 'replay' | 'correct';
  decidedAt: Date;
  priorInterpretationId: string | null;
  newInterpretationId: string | null;
  priorPublicationId: string | null;
  newPublicationId: string | null;
  expectedPublicationId: string | null;
  sourceId: string | null;
  enrollmentId: string | null;
}

export interface PolicyTransitionFact {
  id: string;
  sourceId: string;
  action: 'disable' | 'enable';
  decidedAt: Date;
}

export interface OriginTransitionFact {
  id: string;
  origin: string;
  action: 'block' | 'clear';
  decidedAt: Date;
}

export interface SlotFacts {
  slot: CalendarSlot;
  runs: RunFact[];
  revisions: RevisionFact[];
  publications: PublicationFact[];
  decisions: DecisionFact[];
  countersByRun: Map<string, Counters>;
}

export interface DailyFacts {
  slots: SlotFacts[];
  policyTransitions: PolicyTransitionFact[];
  originTransitions: OriginTransitionFact[];
}

function idCompare(left: string, right: string): number {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  } catch {
    return left.localeCompare(right);
  }
}

function sortNumericIds(ids: string[]): string[] {
  return [...ids].sort(idCompare);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

export async function loadDailyFacts(
  tx: Executor,
  input: { slots: CalendarSlot[]; origin: 'live_http' | 'simulation'; asOf: Date },
): Promise<DailyFacts> {
  if (input.slots.length === 0) return { slots: [], policyTransitions: [], originTransitions: [] };
  const keys = input.slots.map((slot) => ({
    eid: slot.enrollmentId,
    sid: slot.scopeId,
    d: slot.localDate,
    k: slot.slotKey.toISOString(),
    op: slot.opensAt.toISOString(),
    cl: slot.closesAt.toISOString(),
  }));
  const keysJson = JSON.stringify(keys);
  const runResult = await sql<{
    run_id: string;
    enrollment_id: string;
    scope_id: string;
    local_date: string;
    slot_key: Date;
    attempt: number;
    status: 'running' | 'completed' | 'failed' | 'quarantined';
    reason_code: string | null;
    retryable: boolean;
    started_at: Date;
    acquisition_completed_at: Date | null;
    finished_at: Date | null;
    stats: unknown;
    opens_at: Date;
    closes_at: Date;
    completed_in_window: boolean;
  }>`
    with expected as (
      select * from jsonb_to_recordset(${keysJson}::jsonb)
        as x(eid bigint, sid bigint, d date, k timestamptz, op timestamptz, cl timestamptz)
    )
    select r.id::text as run_id, r.enrollment_id::text as enrollment_id, r.scope_id::text as scope_id,
      to_char(r.local_date, 'YYYY-MM-DD') as local_date, r.scheduled_for as slot_key, r.attempt,
      r.status, r.reason_code, r.retryable, r.started_at, r.acquisition_completed_at, r.finished_at,
      r.stats, x.op as opens_at, x.cl as closes_at,
      (r.started_at >= x.op and r.acquisition_completed_at is not null
       and r.acquisition_completed_at >= x.op and r.acquisition_completed_at < x.cl) as completed_in_window
    from expected x
    join run r on r.enrollment_id = x.eid and r.scope_id = x.sid
      and r.local_date = x.d and r.scheduled_for = x.k
    where r.acquisition_origin = ${input.origin}
    order by x.d, x.eid, x.sid, r.attempt, r.id
  `.execute(tx);
  const runs: RunFact[] = runResult.rows.map((row) => ({
    runId: String(row.run_id),
    enrollmentId: String(row.enrollment_id),
    scopeId: String(row.scope_id),
    localDate: row.local_date,
    slotKey: new Date(row.slot_key),
    attempt: Number(row.attempt),
    status: row.status,
    reasonCode: row.reason_code,
    retryable: row.retryable,
    startedAt: new Date(row.started_at),
    acquisitionCompletedAt: row.acquisition_completed_at ? new Date(row.acquisition_completed_at) : null,
    finishedAt: row.finished_at ? new Date(row.finished_at) : null,
    stats: row.stats,
    opensAt: new Date(row.opens_at),
    closesAt: new Date(row.closes_at),
    completedInWindow: row.completed_in_window === true,
  }));
  const runById = new Map(runs.map((run) => [run.runId, run]));
  const runIds = runs.map((run) => run.runId);

  let revisions: RevisionFact[] = [];
  let publications: PublicationFact[] = [];
  let decisions: DecisionFact[] = [];
  const countersByRun = new Map<string, Counters>();

  if (runIds.length > 0) {
    const revisionResult = await sql<{
      id: string;
      run_id: string;
      supersedes_id: string | null;
      state: RevisionFact['state'];
      created_at: Date;
      hard_reasons: unknown;
      hold_reasons: unknown;
    }>`
      select i.id::text as id, i.run_id::text as run_id, i.supersedes_id::text as supersedes_id,
        i.state, i.created_at,
        i.quality_report->'hardReasons' as hard_reasons,
        i.quality_report->'holdReasons' as hold_reasons
      from interpretation i
      where i.run_id = any(${runIds}::bigint[])
      order by i.id
    `.execute(tx);
    revisions = revisionResult.rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      supersedesId: row.supersedes_id === null ? null : String(row.supersedes_id),
      state: row.state,
      createdAt: new Date(row.created_at),
      hardReasons: asStringArray(row.hard_reasons),
      holdReasons: asStringArray(row.hold_reasons),
    }));

    const publicationResult = await sql<{
      id: string;
      scope_id: string;
      scheduled_for: Date;
      interpretation_id: string;
      run_id: string;
      published_at: Date;
      superseded_at: Date | null;
      delivered_in_window: boolean;
      before_window: boolean;
      before_completion: boolean;
    }>`
      with expected as (
        select * from jsonb_to_recordset(${keysJson}::jsonb)
          as x(eid bigint, sid bigint, d date, k timestamptz, op timestamptz, cl timestamptz)
      )
      select p.id::text as id, p.scope_id::text as scope_id, p.scheduled_for,
        p.interpretation_id::text as interpretation_id, i.run_id::text as run_id,
        p.published_at, p.superseded_at,
        (p.published_at >= x.op and p.published_at < x.cl) as delivered_in_window,
        (p.published_at < x.op) as before_window,
        (r.acquisition_completed_at is not null
          and p.published_at < r.acquisition_completed_at) as before_completion
      from publication p
      join interpretation i on i.id = p.interpretation_id
        and i.scope_id = p.scope_id and i.scheduled_for = p.scheduled_for
      join run r on r.id = i.run_id
      join expected x on x.eid = r.enrollment_id and x.sid = r.scope_id
        and x.d = r.local_date and x.k = r.scheduled_for
      where i.run_id = any(${runIds}::bigint[]) and i.state = 'accepted'
      order by p.published_at asc, p.id asc
    `.execute(tx);
    publications = publicationResult.rows.map((row) => ({
      id: String(row.id),
      scopeId: String(row.scope_id),
      scheduledFor: new Date(row.scheduled_for),
      interpretationId: String(row.interpretation_id),
      runId: String(row.run_id),
      publishedAt: new Date(row.published_at),
      supersededAt: row.superseded_at ? new Date(row.superseded_at) : null,
      deliveredInWindow: row.delivered_in_window === true,
      beforeWindow: row.before_window === true,
      beforeCompletion: row.before_completion === true,
    }));

    const revisionIds = revisions.map((revision) => revision.id);
    if (revisionIds.length > 0) {
      const decisionResult = await sql<{
        id: string;
        action: DecisionFact['action'];
        decided_at: Date;
        prior_interpretation_id: string | null;
        new_interpretation_id: string | null;
        prior_publication_id: string | null;
        new_publication_id: string | null;
        expected_publication_id: string | null;
        source_id: string | null;
        enrollment_id: string | null;
      }>`
        select d.id::text as id, d.action, d.decided_at,
          d.prior_interpretation_id::text as prior_interpretation_id,
          d.new_interpretation_id::text as new_interpretation_id,
          d.prior_publication_id::text as prior_publication_id,
          d.new_publication_id::text as new_publication_id,
          d.expected_publication_id::text as expected_publication_id,
          d.source_id::text as source_id, d.enrollment_id::text as enrollment_id
        from ledger_decision d
        where d.action in ('approve','reject','replay','correct')
          and (d.prior_interpretation_id = any(${revisionIds}::bigint[])
            or d.new_interpretation_id = any(${revisionIds}::bigint[]))
        order by d.id
      `.execute(tx);
      decisions = decisionResult.rows.map((row) => ({
        id: String(row.id),
        action: row.action,
        decidedAt: new Date(row.decided_at),
        priorInterpretationId:
          row.prior_interpretation_id === null ? null : String(row.prior_interpretation_id),
        newInterpretationId:
          row.new_interpretation_id === null ? null : String(row.new_interpretation_id),
        priorPublicationId:
          row.prior_publication_id === null ? null : String(row.prior_publication_id),
        newPublicationId:
          row.new_publication_id === null ? null : String(row.new_publication_id),
        expectedPublicationId:
          row.expected_publication_id === null ? null : String(row.expected_publication_id),
        sourceId: row.source_id === null ? null : String(row.source_id),
        enrollmentId: row.enrollment_id === null ? null : String(row.enrollment_id),
      }));
    }

    const dispatchResult = await sql<{
      run_id: string;
      reservations: number;
      outcomes: number;
      captured: number;
      transport_errors: number;
      http_errors: number;
      blocked: number;
      invalid_responses: number;
      late: number;
      not_sent: number;
      unknown: number;
    }>`
      select run_id::text as run_id,
        count(*) filter (where phase = 'reserved')::int as reservations,
        count(*) filter (where phase = 'outcome')::int as outcomes,
        count(*) filter (where phase = 'outcome' and outcome = 'captured')::int as captured,
        count(*) filter (where phase = 'outcome' and outcome = 'transport_error')::int as transport_errors,
        count(*) filter (where phase = 'outcome' and outcome = 'http_error')::int as http_errors,
        count(*) filter (where phase = 'outcome' and outcome = 'blocked')::int as blocked,
        count(*) filter (where phase = 'outcome' and outcome = 'invalid_response')::int as invalid_responses,
        count(*) filter (where phase = 'outcome' and outcome = 'late')::int as late,
        count(*) filter (where phase = 'outcome' and outcome = 'not_sent')::int as not_sent,
        count(*) filter (where phase = 'outcome' and outcome = 'unknown')::int as unknown
      from dispatch_event
      where run_id = any(${runIds}::bigint[])
      group by run_id
    `.execute(tx);
    for (const row of dispatchResult.rows) {
      const reservations = Number(row.reservations);
      const outcomes = Number(row.outcomes);
      if (reservations < outcomes) {
        throw new ReadError('READ_INCONSISTENT', ' dispatch outcomes exceed reservations');
      }
      countersByRun.set(String(row.run_id), {
        reservations,
        outcomes,
        captured: Number(row.captured),
        transportErrors: Number(row.transport_errors),
        httpErrors: Number(row.http_errors),
        blocked: Number(row.blocked),
        invalidResponses: Number(row.invalid_responses),
        late: Number(row.late),
        notSent: Number(row.not_sent),
        unknown: Number(row.unknown),
        pendingReservations: reservations - outcomes,
      });
    }
  }

  const sourceIds = [...new Set(input.slots.map((slot) => slot.sourceId))];
  let policyTransitions: PolicyTransitionFact[] = [];
  if (sourceIds.length > 0) {
    const transitionResult = await sql<{
      id: string;
      source_id: string;
      action: 'disable' | 'enable';
      decided_at: Date;
    }>`
      select d.id::text as id, d.source_id::text as source_id, d.action, d.decided_at
      from ledger_decision d
      where d.source_id = any(${sourceIds}::bigint[])
        and d.action in ('disable','enable')
        and d.decided_at <= ${input.asOf.toISOString()}::timestamptz
      order by d.decided_at asc, d.id asc
    `.execute(tx);
    policyTransitions = transitionResult.rows.map((row) => ({
      id: String(row.id),
      sourceId: String(row.source_id),
      action: row.action,
      decidedAt: new Date(row.decided_at),
    }));
  }

  const originKeys = [
    ...new Set(
      input.slots
        .map((slot) => (findSource(slot.sourceKey) ? originFor(slot.sourceKey) : null))
        .filter((origin): origin is string => origin !== null),
    ),
  ];
  let originTransitions: OriginTransitionFact[] = [];
  if (originKeys.length > 0) {
    const originResult = await sql<{
      id: string;
      action: 'origin_block' | 'origin_clear';
      decided_at: Date;
      origin: string | null;
    }>`
      select d.id::text as id, d.action, d.decided_at, d.detail->>'origin' as origin
      from ledger_decision d
      where d.action in ('origin_block','origin_clear')
        and d.decided_at <= ${input.asOf.toISOString()}::timestamptz
        and d.detail->>'origin' = any(${originKeys}::text[])
      order by d.decided_at asc, d.id asc
    `.execute(tx);
    originTransitions = originResult.rows
      .filter((row): row is typeof row & { origin: string } => typeof row.origin === 'string' && row.origin.length > 0)
      .map((row) => ({
        id: String(row.id),
        origin: row.origin,
        action: row.action === 'origin_block' ? 'block' : 'clear',
        decidedAt: new Date(row.decided_at),
      }));
  }

  // Group facts by the exact expected slot key; duplicate expected slots are inconsistent.
  const slotKey = (enrollmentId: string, scopeId: string, localDate: string, slotKeyIso: string) =>
    JSON.stringify([enrollmentId, scopeId, localDate, slotKeyIso]);
  const slotIndex = new Map<string, number>();
  input.slots.forEach((slot, index) => {
    const key = slotKey(slot.enrollmentId, slot.scopeId, slot.localDate, slot.slotKey.toISOString());
    if (slotIndex.has(key)) throw new ReadError('READ_INCONSISTENT', ' duplicate expected slot');
    slotIndex.set(key, index);
  });
  const slotFacts: SlotFacts[] = input.slots.map((slot) => ({
    slot,
    runs: [],
    revisions: [],
    publications: [],
    decisions: [],
    countersByRun: new Map(),
  }));
  for (const run of runs) {
    const key = slotKey(run.enrollmentId, run.scopeId, run.localDate, run.slotKey.toISOString());
    const index = slotIndex.get(key);
    if (index === undefined) throw new ReadError('READ_INCONSISTENT', ' matched run does not map to expected slot');
    slotFacts[index]!.runs.push(run);
    const counters = countersByRun.get(run.runId);
    if (counters) slotFacts[index]!.countersByRun.set(run.runId, counters);
  }
  const revisionRunById = new Map(revisions.map((revision) => [revision.id, revision.runId]));
  for (const revision of revisions) {
    const run = runById.get(revision.runId);
    if (!run) throw new ReadError('READ_INCONSISTENT', ' revision without matched run');
    const key = slotKey(run.enrollmentId, run.scopeId, run.localDate, run.slotKey.toISOString());
    const index = slotIndex.get(key);
    if (index === undefined) throw new ReadError('READ_INCONSISTENT', ' revision slot mismatch');
    slotFacts[index]!.revisions.push(revision);
  }
  for (const publication of publications) {
    const run = runById.get(publication.runId);
    if (!run) throw new ReadError('READ_INCONSISTENT', ' publication without matched run');
    const key = slotKey(run.enrollmentId, run.scopeId, run.localDate, run.slotKey.toISOString());
    const index = slotIndex.get(key);
    if (
      index === undefined ||
      publication.scopeId !== run.scopeId ||
      publication.scheduledFor.getTime() !== run.slotKey.getTime()
    ) {
      throw new ReadError('READ_INCONSISTENT', ' publication attached to a different slot');
    }
    slotFacts[index]!.publications.push(publication);
  }
  const revisionSlotIndex = new Map<string, number>();
  slotFacts.forEach((slot, index) => {
    for (const revision of slot.revisions) revisionSlotIndex.set(revision.id, index);
  });
  for (const decision of decisions) {
    let index: number | undefined;
    if (decision.priorInterpretationId) index = revisionSlotIndex.get(decision.priorInterpretationId);
    if (index === undefined && decision.newInterpretationId) {
      index = revisionSlotIndex.get(decision.newInterpretationId);
    }
    if (index === undefined) continue;
    if (!slotFacts[index]!.decisions.some((existing) => existing.id === decision.id)) {
      slotFacts[index]!.decisions.push(decision);
    }
  }
  for (const slot of slotFacts) {
    slot.runs.sort((a, b) => a.attempt - b.attempt || idCompare(a.runId, b.runId));
    slot.revisions.sort((a, b) => idCompare(a.id, b.id));
    slot.publications.sort(
      (a, b) => a.publishedAt.getTime() - b.publishedAt.getTime() || idCompare(a.id, b.id),
    );
    slot.decisions.sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || idCompare(a.id, b.id));
  }
  return { slots: slotFacts, policyTransitions, originTransitions };
}

export interface PolicyWindowFact {
  suspensionIntervals: Array<{ from: Date; to: Date }>;
  suspensionKind: 'none' | 'partial' | 'full';
  policyHistoryInconsistent: boolean;
}

export function computePolicyWindow(
  slot: CalendarSlot,
  transitions: PolicyTransitionFact[],
  asOf: Date,
): PolicyWindowFact {
  const sourceTransitions = transitions
    .filter((transition) => transition.sourceId === slot.sourceId)
    .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || idCompare(a.id, b.id));
  const intervals: Array<{ from: Date; to: Date }> = [];
  let openStart: Date | null = null;
  for (const transition of sourceTransitions) {
    if (transition.action === 'disable') {
      if (openStart === null) openStart = transition.decidedAt;
    } else if (openStart !== null) {
      if (openStart.getTime() < transition.decidedAt.getTime()) {
        intervals.push({ from: openStart, to: transition.decidedAt });
      }
      openStart = null;
    }
  }
  if (openStart !== null && openStart.getTime() < asOf.getTime()) {
    intervals.push({ from: openStart, to: asOf });
  }
  const clipped: Array<{ from: Date; to: Date }> = [];
  const clipEnd = Math.min(slot.closesAt.getTime(), asOf.getTime());
  for (const interval of intervals) {
    const from = Math.max(interval.from.getTime(), slot.opensAt.getTime());
    const to = Math.min(interval.to.getTime(), clipEnd);
    if (from < to) clipped.push({ from: new Date(from), to: new Date(to) });
  }
  clipped.sort((a, b) => a.from.getTime() - b.from.getTime());
  const merged: Array<{ from: Date; to: Date }> = [];
  for (const interval of clipped) {
    const last = merged[merged.length - 1];
    if (last && interval.from.getTime() <= last.to.getTime()) {
      if (interval.to.getTime() > last.to.getTime()) last.to = interval.to;
    } else {
      merged.push({ ...interval });
    }
  }
  const fullWindowCovered =
    slot.closesAt.getTime() <= asOf.getTime() &&
    merged.some(
      (interval) =>
        interval.from.getTime() <= slot.opensAt.getTime() &&
        interval.to.getTime() >= slot.closesAt.getTime(),
    );
  const latestTransition = sourceTransitions[sourceTransitions.length - 1];
  const policyHistoryInconsistent =
    latestTransition !== undefined &&
    ((latestTransition.action === 'disable' && slot.enabled) ||
      (latestTransition.action === 'enable' && !slot.enabled));
  return {
    suspensionIntervals: merged,
    suspensionKind: merged.length === 0 ? 'none' : fullWindowCovered ? 'full' : 'partial',
    policyHistoryInconsistent,
  };
}

export interface ActionabilityContext {
  successors: Set<string>;
  closedByDecision: Set<string>;
}

export function buildActionability(revisions: RevisionFact[], decisions: DecisionFact[]): ActionabilityContext {
  const successors = new Set<string>();
  for (const revision of revisions) {
    if (revision.supersedesId !== null) successors.add(revision.supersedesId);
  }
  const closedByDecision = new Set<string>();
  for (const decision of decisions) {
    if (
      decision.priorInterpretationId !== null &&
      (decision.action === 'approve' ||
        decision.action === 'reject' ||
        decision.action === 'replay' ||
        decision.action === 'correct')
    ) {
      closedByDecision.add(decision.priorInterpretationId);
    }
  }
  return { successors, closedByDecision };
}

export function isActionableHold(revision: RevisionFact, context: ActionabilityContext): boolean {
  return (
    revision.state === 'review_required' &&
    !context.successors.has(revision.id) &&
    !context.closedByDecision.has(revision.id)
  );
}

export function sortedReasonIds(ids: Iterable<string>): string[] {
  return sortNumericIds([...ids]);
}

export function sumCounters(attempts: Array<{ counters: Counters }>): Counters {
  const total = emptyCounters();
  for (const attempt of attempts) {
    total.reservations += attempt.counters.reservations;
    total.outcomes += attempt.counters.outcomes;
    total.captured += attempt.counters.captured;
    total.transportErrors += attempt.counters.transportErrors;
    total.httpErrors += attempt.counters.httpErrors;
    total.blocked += attempt.counters.blocked;
    total.invalidResponses += attempt.counters.invalidResponses;
    total.late += attempt.counters.late;
    total.notSent += attempt.counters.notSent;
    total.unknown += attempt.counters.unknown;
    total.pendingReservations += attempt.counters.pendingReservations;
  }
  return total;
}

export interface AttemptSummary {
  runId: string;
  attempt: number;
  status: 'running' | 'completed' | 'failed' | 'quarantined';
  reasonCode: string | null;
  retryable: boolean;
  startedAt: Date;
  acquisitionCompletedAt: Date | null;
  finishedAt: Date | null;
  completedInWindow: boolean;
  initialInterpretationId: string | null;
  initialInterpretationState: string | null;
  initialPublicationId: string | null;
  initialPublishedAt: Date | null;
  stats: unknown;
  counters: Counters;
}

export interface PublishedSummary {
  publicationId: string;
  interpretationId: string;
  runId: string;
  publishedAt: Date;
  deliveredInWindow: boolean;
}

export interface CandidateSummary {
  interpretationId: string;
  runId: string;
  state: RevisionFact['state'];
  disposition: 'none' | 'approved' | 'rejected' | 'replayed' | 'corrected';
  decidedAt: Date | null;
  reasons: string[];
}

export interface SlotSummary {
  slot: CalendarSlot;
  policy: PolicyWindowFact;
  attempts: AttemptSummary[];
  counters: Counters;
  firstPublication: PublishedSummary | null;
  acceptedPublication: PublishedSummary | null;
  publicationCount: number;
  supersededPublicationCount: number;
  latestCandidate: CandidateSummary | null;
  outstandingReviewIds: string[];
  effectiveDecision: 'none' | 'quarantined' | 'review-required' | 'rejected' | 'accepted';
  effectiveInterpretationId: string | null;
  decisionReasons: string[];
  originalInterpretationId: string | null;
  originalInterpretationState: string | null;
  acquisitionRunId: string | null;
  acquisitionStartedAt: Date | null;
  acquisitionCompletedAt: Date | null;
  window: 'upcoming' | 'open' | 'closed';
  acquisition: 'none' | 'running' | 'failed' | 'incomplete' | 'complete';
  publication: 'none' | 'on-time' | 'late';
  display: { code: string; label: string };
  measures: {
    completeInWindow: boolean;
    firstPublishedInWindow: boolean;
    acceptedNow: boolean;
  };
  flags: {
    enabledNow: boolean;
    disabledDuringWindow: 'none' | 'partial' | 'full';
    policyHistoryInconsistent: boolean;
    interrupted: boolean;
    overdue: boolean;
    corrected: boolean;
    approvedLater: boolean;
    replayed: boolean;
    policyDisabledAtAttempt: boolean;
    originStopDuringWindow: boolean | null;
  };
}

function publicationSummary(
  publication: PublicationFact,
  slot: CalendarSlot,
): PublishedSummary {
  const opens = slot.opensAt.getTime();
  const closes = slot.closesAt.getTime();
  const publishedMs = publication.publishedAt.getTime();
  if (
    !Number.isFinite(publishedMs) ||
    publication.beforeWindow === true ||
    (publication.beforeWindow === undefined && publishedMs < opens)
  ) {
    throw new ReadError('READ_INCONSISTENT', 'publication appears before its acquisition window');
  }
  const deliveredInWindow =
    publication.deliveredInWindow === true
      ? true
      : publication.deliveredInWindow === false
        ? false
        : publishedMs >= opens && publishedMs < closes;
  return {
    publicationId: publication.id,
    interpretationId: publication.interpretationId,
    runId: publication.runId,
    publishedAt: publication.publishedAt,
    deliveredInWindow,
  };
}

export function summarizeSlot(
  facts: SlotFacts,
  policyTransitions: PolicyTransitionFact[],
  asOf: Date,
  originTransitions: OriginTransitionFact[] = [],
): SlotSummary {
  const slot = facts.slot;
  const policy = computePolicyWindow(slot, policyTransitions, asOf);
  const revisionsById = new Map(facts.revisions.map((revision) => [revision.id, revision]));
  const revisionsByRun = new Map<string, RevisionFact[]>();
  for (const revision of facts.revisions) {
    const list = revisionsByRun.get(revision.runId) ?? [];
    list.push(revision);
    revisionsByRun.set(revision.runId, list);
  }
  for (const list of revisionsByRun.values()) {
    list.sort((a, b) => idCompare(a.id, b.id));
  }
  const revisionById = (id: string) => revisionsById.get(id)!;
  void revisionById;

  const runById = new Map(facts.runs.map((run) => [run.runId, run]));
  const publicationSummaries = facts.publications
    .map((publication) => {
      const run = runById.get(publication.runId);
      if (!run) throw new ReadError('READ_INCONSISTENT', 'publication without matched run');
      if (
        publication.beforeCompletion === true ||
        (publication.beforeCompletion === undefined &&
          run.acquisitionCompletedAt !== null &&
          publication.publishedAt.getTime() < run.acquisitionCompletedAt.getTime())
      ) {
        throw new ReadError('READ_INCONSISTENT', 'publication precedes acquisition completion');
      }
      return publicationSummary(publication, slot);
    })
    .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime() || idCompare(a.publicationId, b.publicationId));
  const activePubs = facts.publications.filter((publication) => publication.supersededAt === null);
  if (activePubs.length > 1) {
    throw new ReadError('READ_INCONSISTENT', 'multiple active publications for one expected slot');
  }
  const firstPublication = publicationSummaries[0] ?? null;
  const acceptedPublication = activePubs[0]
    ? publicationSummary(activePubs[0], slot)
    : null;

  const attempts: AttemptSummary[] = facts.runs.map((run) => {
    if (run.scopeId !== slot.scopeId || run.enrollmentId !== slot.enrollmentId) {
      throw new ReadError('READ_INCONSISTENT', 'run does not belong to expected slot');
    }
    const runRevisions = revisionsByRun.get(run.runId) ?? [];
    const roots = runRevisions.filter((revision) => revision.supersedesId === null);
    if (roots.length > 1) throw new ReadError('READ_INCONSISTENT', 'multiple root interpretations for one run');
    const root = roots[0] ?? null;
    const rootPublications = root
      ? publicationSummaries
          .filter((publication) => publication.interpretationId === root.id)
          .sort((a, b) => idCompare(a.publicationId, b.publicationId))
      : [];
    const firstRootPublication = rootPublications[0] ?? null;
    return {
      runId: run.runId,
      attempt: run.attempt,
      status: run.status,
      reasonCode: run.reasonCode,
      retryable: run.retryable,
      startedAt: run.startedAt,
      acquisitionCompletedAt: run.acquisitionCompletedAt,
      finishedAt: run.finishedAt,
      completedInWindow: run.completedInWindow,
      initialInterpretationId: root?.id ?? null,
      initialInterpretationState: root?.state ?? null,
      initialPublicationId: firstRootPublication?.publicationId ?? null,
      initialPublishedAt: firstRootPublication?.publishedAt ?? null,
      stats: run.stats,
      counters: facts.countersByRun.get(run.runId) ?? emptyCounters(),
    };
  });
  attempts.sort((a, b) => a.attempt - b.attempt || idCompare(a.runId, b.runId));
  const latestAttempt = attempts[attempts.length - 1] ?? null;
  const counters = sumCounters(attempts);

  const actionability = buildActionability(facts.revisions, facts.decisions);
  const actionable = facts.revisions.filter((revision) => isActionableHold(revision, actionability));
  const outstandingReviewIds = sortedReasonIds(actionable.map((revision) => revision.id));
  const latestRevision = facts.revisions.length > 0 ? facts.revisions[facts.revisions.length - 1]! : null;

  const dispositionFor = (revision: RevisionFact): CandidateSummary['disposition'] => {
    const createdBy = facts.decisions
      .filter((decision) => decision.newInterpretationId === revision.id)
      .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || idCompare(a.id, b.id));
    const latestCreatedBy = createdBy[createdBy.length - 1];
    if (latestCreatedBy) {
      if (latestCreatedBy.action === 'approve') return 'approved';
      if (latestCreatedBy.action === 'correct') return 'corrected';
      if (latestCreatedBy.action === 'replay') return 'replayed';
    }
    const rejected = facts.decisions
      .filter(
        (decision) => decision.priorInterpretationId === revision.id && decision.action === 'reject',
      )
      .sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || idCompare(a.id, b.id));
    if (rejected.length > 0) return 'rejected';
    return 'none';
  };
  const reasonsForRevision = (revision: RevisionFact | null): string[] => {
    if (!revision) return [];
    const source = revision.state === 'quarantined' ? revision.hardReasons : revision.holdReasons;
    const values = source.length > 0 ? source : revision.hardReasons;
    return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  };
  const latestCandidate: CandidateSummary | null = latestRevision
    ? {
        interpretationId: latestRevision.id,
        runId: latestRevision.runId,
        state: latestRevision.state,
        disposition: dispositionFor(latestRevision),
        decidedAt:
          facts.decisions
            .filter(
              (decision) =>
                decision.priorInterpretationId === latestRevision.id ||
                decision.newInterpretationId === latestRevision.id,
            )
            .map((decision) => decision.decidedAt)
            .sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
        reasons: reasonsForRevision(latestRevision),
      }
    : null;

  const effectiveDecision: SlotSummary['effectiveDecision'] = acceptedPublication
    ? 'accepted'
    : latestRevision
      ? (() => {
          const disposition = dispositionFor(latestRevision);
          if (disposition === 'rejected') return 'rejected';
          if (latestRevision.state === 'accepted') return 'accepted';
          if (latestRevision.state === 'review_required') return 'review-required';
          if (latestRevision.state === 'quarantined') return 'quarantined';
          return 'none';
        })()
      : 'none';
  const effectiveInterpretationId =
    acceptedPublication?.interpretationId ?? latestRevision?.id ?? null;
  const decisionReasons = effectiveDecision === 'accepted' ? [] : reasonsForRevision(latestRevision);

  const completeAttempts = attempts.filter((attempt) => attempt.acquisitionCompletedAt !== null);
  const primaryAcquisitionAttempt =
    (acceptedPublication
      ? attempts.find(
          (attempt) =>
            attempt.runId === acceptedPublication.runId && attempt.acquisitionCompletedAt !== null,
        )
      : undefined) ??
    completeAttempts[0] ??
    latestAttempt;
  const primaryInterpretationAttempt =
    primaryAcquisitionAttempt
      ? attempts.find(
          (attempt) =>
            attempt.runId === primaryAcquisitionAttempt.runId &&
            attempt.initialInterpretationId !== null,
        ) ?? primaryAcquisitionAttempt
      : null;
  const rootAttempt = primaryInterpretationAttempt ?? attempts.find((attempt) => attempt.initialInterpretationId !== null) ?? null;
  const originalInterpretationId = rootAttempt?.initialInterpretationId ?? null;
  const originalInterpretationState = rootAttempt?.initialInterpretationState ?? null;

  let acquisition: SlotSummary['acquisition'];
  if (completeAttempts.length > 0) acquisition = 'complete';
  else if (attempts.length === 0) acquisition = 'none';
  else if (latestAttempt?.status === 'running') acquisition = 'running';
  else if (
    attempts.some((attempt) => attempt.counters.captured > 0) ||
    latestAttempt?.status === 'quarantined'
  ) {
    acquisition = 'incomplete';
  } else acquisition = 'failed';

  const firstPublishedInWindow = firstPublication?.deliveredInWindow === true;
  const publication: SlotSummary['publication'] = firstPublication
    ? firstPublishedInWindow
      ? 'on-time'
      : 'late'
    : 'none';
  const window: SlotSummary['window'] =
    asOf.getTime() < slot.opensAt.getTime()
      ? 'upcoming'
      : asOf.getTime() < slot.closesAt.getTime()
        ? 'open'
        : 'closed';
  const overdue = attempts.some(
    (attempt) => attempt.status === 'running' && asOf.getTime() >= slot.closesAt.getTime(),
  );
  const interrupted =
    attempts.some(
      (attempt) =>
        attempt.reasonCode === 'INTERRUPTED' ||
        attempt.reasonCode === 'INTERRUPTED_AFTER_CAPTURE',
    ) || overdue;
  const approvedLater =
    acceptedPublication !== null &&
    (originalInterpretationState === 'review_required' ||
      facts.decisions.some((decision) => decision.action === 'approve')) &&
    facts.decisions.some(
      (decision) => decision.action === 'approve' && decision.priorInterpretationId !== null,
    );
  const corrected =
    facts.decisions.some((decision) => decision.action === 'correct') ||
    facts.publications.some((publicationRow) => publicationRow.supersededAt !== null) ||
    (originalInterpretationState === 'accepted' &&
      acceptedPublication !== null &&
      acceptedPublication.interpretationId !== rootAttempt?.initialInterpretationId);
  const replayed = facts.decisions.some((decision) => decision.action === 'replay');
  const policyDisabledAtAttempt = attempts.some(
    (attempt) => attempt.reasonCode === 'POLICY_DISABLED',
  );

  let display: SlotSummary['display'];
  if (overdue) display = { code: 'OVERDUE', label: 'Running past close — reconcile' };
  else if (acceptedPublication) {
    display = firstPublishedInWindow
      ? { code: 'PUBLISHED_ON_TIME', label: 'Published on time' }
      : { code: 'PUBLISHED_LATE', label: 'Published late' };
  } else if (firstPublication) {
    display = { code: 'HISTORY_ONLY', label: 'Previously published — not current' };
  } else if (effectiveDecision === 'rejected') {
    display = { code: 'REJECTED', label: 'Review rejected' };
  } else if (effectiveDecision === 'review-required') {
    display = { code: 'REVIEW_REQUIRED', label: 'Awaiting review' };
  } else if (effectiveDecision === 'quarantined') {
    display = { code: 'QUARANTINED', label: 'Quarantined' };
  } else if (effectiveDecision === 'accepted') {
    display = { code: 'ACCEPTED_UNPUBLISHED', label: 'Accepted — not published' };
  } else if (latestAttempt?.status === 'running') {
    display = { code: 'RUNNING', label: 'Running' };
  } else if (latestAttempt?.status === 'failed') {
    display = interrupted
      ? { code: 'INTERRUPTED', label: 'Interrupted' }
      : { code: 'FAILED', label: 'Failed' };
  } else if (!latestAttempt) {
    if (window === 'upcoming') display = { code: 'UPCOMING', label: 'Upcoming' };
    else if (window === 'open') display = { code: 'DUE', label: 'Open — no attempt yet' };
    else display = { code: 'NO_RECORDED_ATTEMPT', label: 'No recorded attempt' };
  } else if (latestAttempt.status === 'quarantined') {
    display = { code: 'QUARANTINED', label: 'Quarantined' };
  } else {
    display = { code: 'INCOMPLETE', label: 'Incomplete' };
  }

  const reviewedOrigin = findSource(slot.sourceKey) ? originFor(slot.sourceKey) : null;
  let originStopDuringWindow: boolean | null = null;
  if (reviewedOrigin !== null) {
    const explicitBlocked = attempts.some((attempt) => attempt.reasonCode === 'ORIGIN_BLOCKED');
    const transitions = originTransitions
      .filter((transition) => transition.origin === reviewedOrigin)
      .sort(
        (a, b) => a.decidedAt.getTime() - b.decidedAt.getTime() || idCompare(a.id, b.id),
      );
    const intervals: Array<{ from: Date; to: Date }> = [];
    let openStart: Date | null = null;
    for (const transition of transitions) {
      if (transition.action === 'block') {
        if (openStart === null) openStart = transition.decidedAt;
      } else if (openStart !== null) {
        if (openStart.getTime() < transition.decidedAt.getTime()) {
          intervals.push({ from: openStart, to: transition.decidedAt });
        }
        openStart = null;
      }
    }
    if (openStart !== null && openStart.getTime() < asOf.getTime()) {
      intervals.push({ from: openStart, to: asOf });
    }
    const clipEnd = Math.min(slot.closesAt.getTime(), asOf.getTime());
    const overlap = intervals.some(
      (interval) =>
        Math.max(interval.from.getTime(), slot.opensAt.getTime()) <
        Math.min(interval.to.getTime(), clipEnd),
    );
    originStopDuringWindow = explicitBlocked || overlap;
  }

  return {
    slot,
    policy,
    attempts,
    counters,
    firstPublication,
    acceptedPublication,
    publicationCount: publicationSummaries.length,
    supersededPublicationCount: facts.publications.filter(
      (publication) => publication.supersededAt !== null,
    ).length,
    latestCandidate,
    outstandingReviewIds,
    effectiveDecision,
    effectiveInterpretationId,
    decisionReasons,
    originalInterpretationId,
    originalInterpretationState,
    acquisitionRunId: primaryAcquisitionAttempt?.runId ?? null,
    acquisitionStartedAt: primaryAcquisitionAttempt?.startedAt ?? null,
    acquisitionCompletedAt: primaryAcquisitionAttempt?.acquisitionCompletedAt ?? null,
    window,
    acquisition,
    publication,
    display,
    measures: {
      completeInWindow: attempts.some((attempt) => attempt.completedInWindow),
      firstPublishedInWindow,
      acceptedNow: acceptedPublication !== null,
    },
    flags: {
      enabledNow: slot.enabled,
      disabledDuringWindow: policy.suspensionKind,
      policyHistoryInconsistent: policy.policyHistoryInconsistent,
      interrupted,
      overdue,
      corrected,
      approvedLater,
      replayed,
      policyDisabledAtAttempt,
      originStopDuringWindow,
    },
  };
}

export async function summarizeDailyFacts(
  facts: DailyFacts,
  asOf: Date,
): Promise<SlotSummary[]> {
  return facts.slots.map((slotFacts) =>
    summarizeSlot(slotFacts, facts.policyTransitions, asOf, facts.originTransitions),
  );
}
