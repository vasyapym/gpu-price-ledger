import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';
import { LEDGER_SCHEMA_CONTRACT } from './profile-guard.js';
import {
  addDaysIso,
  daysBetweenIso,
  listExpectedSlots,
  localDateAt,
  parseIsoDateStrict,
  type CalendarSlot,
} from './daily-calendar.js';
import {
  loadDailyFacts,
  summarizeSlot,
  type AttemptSummary,
  type CandidateSummary,
  type Counters,
  type PublishedSummary,
  type SlotSummary,
} from './daily-facts.js';
import {
  reasonsFromValues,
  reasonFromCode,
  type Reason,
} from './coverage-reasons.js';
import { findSource, originFor } from '../sources/registry.js';
import {
  loadShoppingProjection,
  type ClassifiedObservation,
  type CoverageDto,
  type MarketDto,
  type ShoppingProjection,
} from './query.js';
import { createReadContext, dataModeNotice, type DataMode, type ReadContext } from './read-context.js';
import { ReadError } from './read-errors.js';
import { withReadSnapshot } from './read-snapshot.js';

export type LedgerMode = 'fixture' | 'simulation' | 'live';
export type ScheduleOrigin = 'live_http' | 'simulation';

export type LedgerReadProfile =
  | { kind: 'fixture'; scheduleOrigin: null }
  | { kind: 'live'; scheduleOrigin: 'live_http' }
  | { kind: 'simulation'; scheduleOrigin: 'simulation' };

export const FIXTURE_READ_PROFILE: LedgerReadProfile = { kind: 'fixture', scheduleOrigin: null };
export const LIVE_READ_PROFILE: LedgerReadProfile = { kind: 'live', scheduleOrigin: 'live_http' };
export const SIMULATION_READ_PROFILE: LedgerReadProfile = {
  kind: 'simulation',
  scheduleOrigin: 'simulation',
};

export function fixtureReadProfile(): LedgerReadProfile {
  return { kind: 'fixture', scheduleOrigin: null };
}
export function liveReadProfile(): LedgerReadProfile {
  return { kind: 'live', scheduleOrigin: 'live_http' };
}
export function simulationReadProfile(): LedgerReadProfile {
  return { kind: 'simulation', scheduleOrigin: 'simulation' };
}

export interface DateRange {
  from: string;
  to: string;
}

export interface ReportRanges {
  requested: DateRange;
  rolling: DateRange;
  today: DateRange;
  merged: DateRange[];
}

export interface Notice {
  code: string;
  label: string;
}

export type ShoppingState =
  | 'inactive'
  | 'disabled'
  | 'no_publication'
  | 'eligible'
  | 'verified_unavailable'
  | 'expired_prices'
  | 'future_only'
  | 'no_qualifying_comparison';

export interface SourceSnapshotNow {
  scopeId: string;
  publicationId: string | null;
  scheduledFor: string | null;
  publishedAt: string | null;
  totalObservations: number;
  freshObservations: number;
  expiredObservations: number;
  futureObservations: number;
  oldestVerifiedAt: string | null;
  newestVerifiedAt: string | null;
  earliestFreshUntil: string | null;
  latestFreshUntil: string | null;
}

export interface SourceNow {
  sourceKey: string;
  storeName: string;
  enabledNow: boolean;
  active: boolean;
  activeScopeCount: number;
  publishedScopeCount: number;
  snapshots: SourceSnapshotNow[];
  totalObservations: number;
  freshObservations: number;
  expiredObservations: number;
  futureObservations: number;
  freshOutOfStock: number;
  freshPreorder: number;
  freshUnknownStock: number;
  currentObservationsWithPrice: number;
  freshLaneObservations: number;
  freshLaneOutOfStock: number;
  expiredCandidates: number;
  futureCandidates: number;
  eligibleOffers: number;
  eligibleSellers: number;
  oldestVerifiedAt: string | null;
  newestVerifiedAt: string | null;
  earliestFreshUntil: string | null;
  latestFreshUntil: string | null;
  nextExpiryAt: string | null;
  lastPriceVerifiedAt: string | null;
  nextEligibleExpiryAt: string | null;
  eligibleOldestVerifiedAt: string | null;
  eligibleNewestVerifiedAt: string | null;
  lastEligibleExpiryAt: string | null;
  shoppingState: ShoppingState;
  mixedAge: boolean;
  originStopNow: boolean | null;
  originStopReason: Reason | null;
  todayScopeIds: string[];
  coverageState: 'none' | 'partial' | 'all';
}

export interface Published {
  publicationId: string;
  interpretationId: string;
  runId: string;
  publishedAt: string;
}

export interface Attempt {
  runId: string;
  attempt: number;
  status: 'running' | 'completed' | 'failed' | 'quarantined';
  reason: Reason | null;
  retryableAtFailure: boolean;
  startedAt: string;
  acquisitionCompletedAt: string | null;
  finishedAt: string | null;
  completedInWindow: boolean;
  initialInterpretationId: string | null;
  initialInterpretationState: string | null;
  initialPublicationId: string | null;
  initialPublishedAt: string | null;
  counters: Counters;
}

export interface CandidateDecision {
  interpretationId: string;
  runId: string;
  state: 'building' | 'accepted' | 'review_required' | 'quarantined' | 'failed';
  disposition: 'none' | 'approved' | 'rejected' | 'replayed' | 'corrected';
  decidedAt: string | null;
  reasons: Reason[];
}

export interface Slot {
  enrollmentId: string;
  scopeId: string;
  sourceKey: string;
  policyId: string;
  localDate: string;
  timezone: string;
  slotKey: string;
  opensAt: string;
  closesAt: string;
  versions: {
    boundaryVersion: number;
    boundaryDigest: string;
    adapterBuild: string;
    rulesVersion: string;
    catalogVersion: string;
    expectedRequests: number;
  };
  window: 'upcoming' | 'open' | 'closed';
  acquisition: 'none' | 'running' | 'failed' | 'incomplete' | 'complete';
  decision: 'none' | 'quarantined' | 'review-required' | 'rejected' | 'accepted';
  publication: 'none' | 'on-time' | 'late';
  display: { code: string; label: string };
  attemptCount: number;
  latestRunId: string | null;
  latestReason: Reason | null;
  attempts: Attempt[];
  counters: Counters;
  acquisitionRunId: string | null;
  acquisitionStartedAt: string | null;
  acquisitionCompletedAt: string | null;
  originalInterpretationId: string | null;
  originalInterpretationState: string | null;
  effectiveInterpretationId: string | null;
  firstPublication: Published | null;
  acceptedPublication: Published | null;
  latestCandidate: CandidateDecision | null;
  publicationCount: number;
  supersededPublicationCount: number;
  decisionReasons: Reason[];
  outstandingReviewIds: string[];
  flags: {
    enabledNow: boolean;
    disabledDuringWindow: 'none' | 'partial' | 'full';
    policyHistoryInconsistent: boolean;
    originStopNow: boolean | null;
    originStopDuringWindow: boolean | null;
    interrupted: boolean;
    overdue: boolean;
    corrected: boolean;
    approvedLater: boolean;
    replayed: boolean;
    policyDisabledAtAttempt: boolean;
    hasOutstandingReview: boolean;
    hasHistoricalDelivery: boolean;
  };
  measures: {
    completeInWindow: boolean;
    firstPublishedInWindow: boolean;
    acceptedNow: boolean;
  };
}

export interface SourceTotals {
  sourceKey: string;
  expectedClosedSlots: number;
  completeAcquisitions: number;
  onTimePublications: number;
  acceptedHistory: number;
  publicationRateBps: number | null;
  attemptedSlots: number;
  noRecordedAttemptSlots: number;
  overdueSlots: number;
  unresolvedReviewSlots: number;
  rejectedSlots: number;
  quarantinedSlots: number;
  correctedSlots: number;
  lateFirstPublications: number;
  coveredDateCount: number;
  completeButUnpublishedSlots: number;
  noHistoricalDeliverySlots: number;
  deliveryWithoutCurrentAcceptanceSlots: number;
  disabledOverlapSlots: number;
  originStopEvidenceSlots: number;
  totalAttempts: number;
  retriedSlots: number;
}

export interface Period {
  from: string;
  to: string;
  closedDates: string[];
  firstCoveredDate: string | null;
  lastCoveredDate: string | null;
  coveredDateCount: number;
  expectedClosedSlots: number;
  completeAcquisitions: number;
  onTimePublications: number;
  acceptedHistory: number;
  publicationRateBps: number | null;
  attemptedSlots: number;
  noRecordedAttemptSlots: number;
  overdueSlots: number;
  unresolvedReviewSlots: number;
  rejectedSlots: number;
  quarantinedSlots: number;
  correctedSlots: number;
  lateFirstPublications: number;
  bySource: SourceTotals[];
  expectedSlots: number;
  closedCalendarDates: number;
  enrolledClosedDates: number;
  scopeCount: number;
  completeButUnpublishedSlots: number;
  noHistoricalDeliverySlots: number;
  deliveryWithoutCurrentAcceptanceSlots: number;
  disabledOverlapSlots: number;
  originStopEvidenceSlots: number;
  totalAttempts: number;
  retriedSlots: number;
}

export interface PeriodWithTarget extends Period {
  targetBps: 9500;
  fullWindow: boolean;
  targetState: 'not-measured' | 'partial' | 'met' | 'below';
}

export interface ReviewItem {
  sourceKey: string;
  scopeId: string;
  localDate: string;
  runId: string;
  interpretationId: string;
  reasons: Reason[];
}

export interface OutstandingReviews {
  total: number;
  items: ReviewItem[];
  hasMore: boolean;
}

export interface OperationReport {
  schemaVersion: 1;
  ledgerMode: LedgerMode;
  asOf: string;
  dataMode: DataMode;
  market: MarketDto;
  localToday: string;
  scheduleMode: 'enrolled' | 'not-enrolled' | 'fixture-no-schedule';
  shopping: {
    coverage: CoverageDto;
    denominator: 'market-active-enabled-sources';
    verifiedSources: number;
    fullyVerifiedSources: number;
    sources: SourceNow[];
  };
  range: DateRange;
  slots: Slot[];
  today: { localDate: string; slots: Slot[] };
  selected: Period;
  rolling30: PeriodWithTarget;
  outstandingReviews: OutstandingReviews;
  notices: Notice[];
}

export interface OperationReportInput {
  marketKey: string;
  context?: ReadContext;
  readContext?: ReadContext;
  profile?: LedgerReadProfile;
  ledgerProfile?: LedgerReadProfile;
  requestedRange?: DateRange;
}

function resolveInputContext(input: OperationReportInput): ReadContext {
  const raw = input.context ?? input.readContext;
  if (!raw) throw new ReadError('READ_INCONSISTENT', 'missing read context');
  return createReadContext(raw.asOf, raw.dataMode);
}

function resolveInputProfile(input: OperationReportInput): LedgerReadProfile {
  const profile = input.profile ?? input.ledgerProfile;
  if (!profile) throw new ReadError('READ_INCONSISTENT', 'missing ledger read profile');
  if (profile.kind === 'fixture' && profile.scheduleOrigin !== null) {
    throw new ReadError('READ_INCONSISTENT', 'invalid fixture read profile');
  }
  if (profile.kind === 'live' && profile.scheduleOrigin !== 'live_http') {
    throw new ReadError('READ_INCONSISTENT', 'invalid live read profile');
  }
  if (profile.kind === 'simulation' && profile.scheduleOrigin !== 'simulation') {
    throw new ReadError('READ_INCONSISTENT', 'invalid simulation read profile');
  }
  return profile;
}

function safeParseDate(value: string): string {
  try {
    return parseIsoDateStrict(value);
  } catch {
    throw new ReadError('INVALID_DATE', 'invalid calendar date');
  }
}

function safeAddDays(value: string, days: number): string {
  try {
    return addDaysIso(value, days);
  } catch {
    throw new ReadError('INVALID_RANGE', 'calendar date boundary unsupported');
  }
}

function safeDaysBetween(from: string, to: string): number {
  try {
    return daysBetweenIso(from, to);
  } catch {
    throw new ReadError('INVALID_DATE', 'invalid calendar date');
  }
}

/** Strict HTTP/CLI range query parser: pair, real ISO dates, 1..30 dates, exclusive end. */
export function parseRequestedRange(
  rawFrom: string | null | undefined,
  rawTo: string | null | undefined,
): DateRange | undefined {
  const presentFrom = rawFrom === undefined || rawFrom === null ? null : rawFrom;
  const presentTo = rawTo === undefined || rawTo === null ? null : rawTo;
  if ((presentFrom === null) !== (presentTo === null)) {
    throw new ReadError('INVALID_RANGE', 'from and to must be supplied together');
  }
  if (presentFrom === null || presentTo === null) return undefined;
  const from = safeParseDate(presentFrom);
  const to = safeParseDate(presentTo);
  const span = safeDaysBetween(from, to);
  if (span <= 0 || span > 30) {
    throw new ReadError('INVALID_RANGE', 'range must cover 1 to 30 dates with an exclusive end');
  }
  return { from, to };
}

function validateDateRange(range: DateRange): DateRange {
  const from = safeParseDate(range.from);
  const to = safeParseDate(range.to);
  const span = safeDaysBetween(from, to);
  if (span <= 0 || span > 30) {
    throw new ReadError('INVALID_RANGE', 'range must cover 1 to 30 dates with an exclusive end');
  }
  return { from, to };
}

export function mergeDateRanges(ranges: readonly DateRange[]): DateRange[] {
  const sorted = [...ranges].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  const merged: DateRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to) {
      if (range.to > last.to) last.to = range.to;
    } else {
      merged.push({ from: range.from, to: range.to });
    }
  }
  return merged;
}

export function normalizeReportRanges(today: string, requestedInput?: DateRange): ReportRanges {
  const localToday = safeParseDate(today);
  const tomorrow = safeAddDays(localToday, 1);
  const requested = requestedInput ? validateDateRange(requestedInput) : null;
  if (requested && requested.to > tomorrow) {
    throw new ReadError('INVALID_RANGE', 'range may not extend beyond tomorrow');
  }
  const chosen: DateRange = requested ?? {
    from: safeAddDays(localToday, -7),
    to: localToday,
  };
  if (chosen.to > tomorrow) {
    throw new ReadError('INVALID_RANGE', 'range may not extend beyond tomorrow');
  }
  const rolling: DateRange = { from: safeAddDays(localToday, -30), to: localToday };
  const todayRange: DateRange = { from: localToday, to: tomorrow };
  return {
    requested: chosen,
    rolling,
    today: todayRange,
    merged: mergeDateRanges([chosen, rolling, todayRange]),
  };
}

function idCompare(left: string, right: string): number {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  } catch {
    return left < right ? -1 : left > right ? 1 : 0;
  }
}

function iso(value: Date): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new ReadError('READ_INCONSISTENT', 'stored instant is invalid');
  }
  return value.toISOString();
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : iso(value);
}

function cloneCounters(counters: Counters): Counters {
  return {
    reservations: counters.reservations,
    outcomes: counters.outcomes,
    captured: counters.captured,
    transportErrors: counters.transportErrors,
    httpErrors: counters.httpErrors,
    blocked: counters.blocked,
    invalidResponses: counters.invalidResponses,
    late: counters.late,
    notSent: counters.notSent,
    unknown: counters.unknown,
    pendingReservations: counters.pendingReservations,
  };
}

function safeVersion(value: string | undefined, fallback = 'UNKNOWN_VERSION'): string {
  if (typeof value !== 'string') return fallback;
  if (value.length === 0 || value.length > 128) return fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/.test(value)) return fallback;
  return value;
}

function safeTimezone(value: string | undefined): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return 'UTC';
  if (!/^[A-Za-z0-9_+\-/]+$/.test(value)) return 'UTC';
  return value;
}

function safeDigest(value: string | undefined): string {
  if (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) return value;
  return 'UNKNOWN_VERSION';
}

interface OriginSafetyRow {
  blocked: boolean;
  reasonCode: string | null;
}

async function loadOriginSafety(tx: Executor): Promise<Map<string, OriginSafetyRow>> {
  const result = await sql<{
    origin: string;
    blocked_at: Date | null;
    block_reason: string | null;
  }>`
    select origin,
      case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at,
      block_reason
    from origin_safety
  `.execute(tx);
  const map = new Map<string, OriginSafetyRow>();
  for (const row of result.rows) {
    map.set(row.origin, {
      blocked: row.blocked_at !== null,
      reasonCode: row.block_reason,
    });
  }
  return map;
}

function originStopForSource(
  profile: LedgerReadProfile,
  sourceKey: string,
  safety: ReadonlyMap<string, OriginSafetyRow>,
): { originStopNow: boolean | null; originStopReason: Reason | null } {
  if (profile.kind === 'fixture') return { originStopNow: null, originStopReason: null };
  const origin = findSource(sourceKey) ? originFor(sourceKey) : null;
  if (origin === null) return { originStopNow: null, originStopReason: null };
  const row = safety.get(origin);
  if (!row || !row.blocked) return { originStopNow: false, originStopReason: null };
  const reason = reasonFromCode(row.reasonCode) ?? {
    code: 'OTHER',
    label: 'Other recorded reason',
  };
  return { originStopNow: true, originStopReason: reason };
}

function summaryToPublished(publication: PublishedSummary | null): Published | null {
  if (!publication) return null;
  return {
    publicationId: publication.publicationId,
    interpretationId: publication.interpretationId,
    runId: publication.runId,
    publishedAt: iso(publication.publishedAt),
  };
}

function summaryToAttempt(attempt: AttemptSummary): Attempt {
  return {
    runId: attempt.runId,
    attempt: attempt.attempt,
    status: attempt.status,
    reason: reasonFromCode(attempt.reasonCode),
    retryableAtFailure: attempt.retryable === true,
    startedAt: iso(attempt.startedAt),
    acquisitionCompletedAt: isoOrNull(attempt.acquisitionCompletedAt),
    finishedAt: isoOrNull(attempt.finishedAt),
    completedInWindow: attempt.completedInWindow === true,
    initialInterpretationId: attempt.initialInterpretationId,
    initialInterpretationState: attempt.initialInterpretationState,
    initialPublicationId: attempt.initialPublicationId,
    initialPublishedAt: isoOrNull(attempt.initialPublishedAt),
    counters: cloneCounters(attempt.counters),
  };
}

function summaryToCandidate(candidate: CandidateSummary): CandidateDecision {
  return {
    interpretationId: candidate.interpretationId,
    runId: candidate.runId,
    state: candidate.state,
    disposition: candidate.disposition,
    decidedAt: isoOrNull(candidate.decidedAt),
    reasons: reasonsFromValues(candidate.reasons),
  };
}

/** Pure slot wire projection from the shared batched fact summary. */
export function buildOperationSlot(
  summary: SlotSummary,
  options: {
    profile: LedgerReadProfile;
    originSafety: ReadonlyMap<string, OriginSafetyRow>;
  },
): Slot {
  const slot = summary.slot;
  const attempts = summary.attempts.map(summaryToAttempt);
  const latestAttempt = summary.attempts[summary.attempts.length - 1] ?? null;
  const firstPublication = summaryToPublished(summary.firstPublication);
  const acceptedPublication = summaryToPublished(summary.acceptedPublication);
  const outstandingReviewIds = [...summary.outstandingReviewIds];
  const stopNow = originStopForSource(options.profile, slot.sourceKey, options.originSafety);
  const fixture = options.profile.kind === 'fixture';
  const boundaryVersion =
    typeof slot.boundaryVersion === 'number' &&
    Number.isSafeInteger(slot.boundaryVersion) &&
    slot.boundaryVersion >= 0
      ? slot.boundaryVersion
      : 0;
  const expectedRequests =
    typeof slot.expectedRequests === 'number' &&
    Number.isSafeInteger(slot.expectedRequests) &&
    slot.expectedRequests >= 0
      ? slot.expectedRequests
      : 0;
  const timezone = safeTimezone(slot.timezone);
  return {
    enrollmentId: slot.enrollmentId,
    scopeId: slot.scopeId,
    sourceKey: slot.sourceKey,
    policyId: slot.policyId,
    localDate: slot.localDate,
    timezone,
    slotKey: iso(slot.slotKey),
    opensAt: iso(slot.opensAt),
    closesAt: iso(slot.closesAt),
    versions: {
      boundaryVersion,
      boundaryDigest: safeDigest(slot.boundaryDigest),
      adapterBuild: safeVersion(slot.adapterBuild),
      rulesVersion: safeVersion(slot.rulesVersion),
      catalogVersion: safeVersion(slot.catalogVersion),
      expectedRequests,
    },
    window: summary.window,
    acquisition: summary.acquisition,
    decision: summary.effectiveDecision,
    publication: summary.publication,
    display: { code: summary.display.code, label: summary.display.label },
    attemptCount: attempts.length,
    latestRunId: latestAttempt?.runId ?? null,
    latestReason: reasonFromCode(latestAttempt?.reasonCode),
    attempts,
    counters: cloneCounters(summary.counters),
    acquisitionRunId: summary.acquisitionRunId,
    acquisitionStartedAt: isoOrNull(summary.acquisitionStartedAt),
    acquisitionCompletedAt: isoOrNull(summary.acquisitionCompletedAt),
    originalInterpretationId: summary.originalInterpretationId,
    originalInterpretationState: summary.originalInterpretationState,
    effectiveInterpretationId: summary.effectiveInterpretationId,
    firstPublication,
    acceptedPublication,
    latestCandidate: summary.latestCandidate ? summaryToCandidate(summary.latestCandidate) : null,
    publicationCount: summary.publicationCount,
    supersededPublicationCount: summary.supersededPublicationCount,
    decisionReasons: reasonsFromValues(summary.decisionReasons),
    outstandingReviewIds,
    flags: {
      enabledNow: summary.flags.enabledNow,
      disabledDuringWindow: summary.flags.disabledDuringWindow,
      policyHistoryInconsistent: summary.flags.policyHistoryInconsistent,
      originStopNow: fixture ? null : stopNow.originStopNow,
      originStopDuringWindow: fixture ? null : summary.flags.originStopDuringWindow,
      interrupted: summary.flags.interrupted,
      overdue: summary.flags.overdue,
      corrected: summary.flags.corrected,
      approvedLater: summary.flags.approvedLater,
      replayed: summary.flags.replayed,
      policyDisabledAtAttempt: summary.flags.policyDisabledAtAttempt,
      hasOutstandingReview: outstandingReviewIds.length > 0,
      hasHistoricalDelivery: firstPublication !== null,
    },
    measures: {
      completeInWindow: summary.measures.completeInWindow,
      firstPublishedInWindow: summary.measures.firstPublishedInWindow,
      acceptedNow: summary.measures.acceptedNow,
    },
  };
}

function assertUniqueSlots(slots: readonly Slot[]): void {
  const seen = new Set<string>();
  for (const slot of slots) {
    const key = JSON.stringify([slot.enrollmentId, slot.scopeId, slot.localDate, slot.slotKey]);
    if (seen.has(key)) throw new ReadError('READ_INCONSISTENT', 'duplicate expected slot');
    seen.add(key);
  }
}

function rateBps(onTime: number, total: number): number | null {
  return total === 0 ? null : Math.round((10000 * onTime) / total);
}

function closedCalendarDateCount(range: DateRange, today: string | undefined): number {
  if (today === undefined) {
    try {
      const span = daysBetweenIso(range.from, range.to);
      return span > 0 ? span : 0;
    } catch {
      return 0;
    }
  }
  if (range.to <= today) {
    const span = daysBetweenIso(range.from, range.to);
    return span > 0 ? span : 0;
  }
  if (range.from >= today) return 0;
  const span = daysBetweenIso(range.from, today);
  return span > 0 ? span : 0;
}

function summarizeSourceTotals(sourceKey: string, closed: readonly Slot[]): SourceTotals {
  const N = closed.length;
  const A = closed.filter((slot) => slot.measures.completeInWindow).length;
  const B = closed.filter((slot) => slot.measures.firstPublishedInWindow).length;
  const C = closed.filter((slot) => slot.measures.acceptedNow).length;
  const dates = new Set(closed.map((slot) => slot.localDate));
  return {
    sourceKey,
    expectedClosedSlots: N,
    completeAcquisitions: A,
    onTimePublications: B,
    acceptedHistory: C,
    publicationRateBps: rateBps(B, N),
    attemptedSlots: closed.filter((slot) => slot.attemptCount > 0).length,
    noRecordedAttemptSlots: closed.filter((slot) => slot.attemptCount === 0).length,
    overdueSlots: closed.filter((slot) => slot.flags.overdue).length,
    unresolvedReviewSlots: closed.filter((slot) => slot.flags.hasOutstandingReview).length,
    rejectedSlots: closed.filter((slot) => slot.decision === 'rejected').length,
    quarantinedSlots: closed.filter((slot) => slot.decision === 'quarantined').length,
    correctedSlots: closed.filter((slot) => slot.flags.corrected).length,
    lateFirstPublications: closed.filter((slot) => slot.publication === 'late').length,
    coveredDateCount: dates.size,
    completeButUnpublishedSlots: closed.filter(
      (slot) => slot.acquisition === 'complete' && slot.firstPublication === null,
    ).length,
    noHistoricalDeliverySlots: closed.filter((slot) => slot.firstPublication === null).length,
    deliveryWithoutCurrentAcceptanceSlots: closed.filter(
      (slot) => slot.firstPublication !== null && slot.acceptedPublication === null,
    ).length,
    disabledOverlapSlots: closed.filter((slot) => slot.flags.disabledDuringWindow !== 'none').length,
    originStopEvidenceSlots: closed.filter((slot) => slot.flags.originStopDuringWindow === true).length,
    totalAttempts: closed.reduce((sum, slot) => sum + slot.attemptCount, 0),
    retriedSlots: closed.filter((slot) => slot.attemptCount > 1).length,
  };
}

export function summarizePeriod(
  slots: readonly Slot[],
  range: DateRange,
  options: { today?: string; includeClosedCalendarDates?: boolean } = {},
): Period {
  assertUniqueSlots(slots);
  const selected = slots.filter((slot) => slot.localDate >= range.from && slot.localDate < range.to);
  const closed = selected.filter((slot) => slot.window === 'closed');
  const N = closed.length;
  const A = closed.filter((slot) => slot.measures.completeInWindow).length;
  const B = closed.filter((slot) => slot.measures.firstPublishedInWindow).length;
  const C = closed.filter((slot) => slot.measures.acceptedNow).length;
  const closedDates = [...new Set(closed.map((slot) => slot.localDate))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const sourceKeys = [...new Set(closed.map((slot) => slot.sourceKey))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const bySource = sourceKeys.map((sourceKey) =>
    summarizeSourceTotals(
      sourceKey,
      closed.filter((slot) => slot.sourceKey === sourceKey),
    ),
  );
  const includeCalendar = options.includeClosedCalendarDates !== false;
  return {
    from: range.from,
    to: range.to,
    closedDates,
    firstCoveredDate: closedDates[0] ?? null,
    lastCoveredDate: closedDates[closedDates.length - 1] ?? null,
    coveredDateCount: closedDates.length,
    expectedClosedSlots: N,
    completeAcquisitions: A,
    onTimePublications: B,
    acceptedHistory: C,
    publicationRateBps: rateBps(B, N),
    attemptedSlots: closed.filter((slot) => slot.attemptCount > 0).length,
    noRecordedAttemptSlots: closed.filter((slot) => slot.attemptCount === 0).length,
    overdueSlots: closed.filter((slot) => slot.flags.overdue).length,
    unresolvedReviewSlots: closed.filter((slot) => slot.flags.hasOutstandingReview).length,
    rejectedSlots: closed.filter((slot) => slot.decision === 'rejected').length,
    quarantinedSlots: closed.filter((slot) => slot.decision === 'quarantined').length,
    correctedSlots: closed.filter((slot) => slot.flags.corrected).length,
    lateFirstPublications: closed.filter((slot) => slot.publication === 'late').length,
    bySource,
    expectedSlots: selected.length,
    closedCalendarDates: includeCalendar ? closedCalendarDateCount(range, options.today) : 0,
    enrolledClosedDates: closedDates.length,
    scopeCount: new Set(selected.map((slot) => slot.scopeId)).size,
    completeButUnpublishedSlots: closed.filter(
      (slot) => slot.acquisition === 'complete' && slot.firstPublication === null,
    ).length,
    noHistoricalDeliverySlots: closed.filter((slot) => slot.firstPublication === null).length,
    deliveryWithoutCurrentAcceptanceSlots: closed.filter(
      (slot) => slot.firstPublication !== null && slot.acceptedPublication === null,
    ).length,
    disabledOverlapSlots: closed.filter((slot) => slot.flags.disabledDuringWindow !== 'none').length,
    originStopEvidenceSlots: closed.filter((slot) => slot.flags.originStopDuringWindow === true).length,
    totalAttempts: closed.reduce((sum, slot) => sum + slot.attemptCount, 0),
    retriedSlots: closed.filter((slot) => slot.attemptCount > 1).length,
  };
}

export function summarizeRolling30(
  slots: readonly Slot[],
  range: DateRange,
  options: { today?: string; includeClosedCalendarDates?: boolean } = {},
): PeriodWithTarget {
  const period = summarizePeriod(slots, range, options);
  const N = period.expectedClosedSlots;
  const B = period.onTimePublications;
  const fullWindow = period.coveredDateCount === 30;
  let targetState: PeriodWithTarget['targetState'];
  if (N === 0) targetState = 'not-measured';
  else if (!fullWindow) targetState = 'partial';
  else targetState = 100 * B >= 95 * N ? 'met' : 'below';
  return {
    ...period,
    targetBps: 9500,
    fullWindow,
    targetState,
  };
}

function minIso(values: readonly string[]): string | null {
  if (values.length === 0) return null;
  let best = values[0]!;
  let bestMs = Date.parse(best);
  for (const value of values) {
    const ms = Date.parse(value);
    if (ms < bestMs) {
      best = value;
      bestMs = ms;
    }
  }
  return best;
}

function maxIso(values: readonly string[]): string | null {
  if (values.length === 0) return null;
  let best = values[0]!;
  let bestMs = Date.parse(best);
  for (const value of values) {
    const ms = Date.parse(value);
    if (ms > bestMs) {
      best = value;
      bestMs = ms;
    }
  }
  return best;
}

function shoppingStateFor(input: {
  active: boolean;
  enabledNow: boolean;
  publishedScopeCount: number;
  eligibleOffers: number;
  qualifyingCandidates: number;
  freshLaneObservations: number;
  freshLaneOutOfStock: number;
  expiredCandidates: number;
  futureCandidates: number;
}): ShoppingState {
  if (!input.active) return 'inactive';
  if (!input.enabledNow) return 'disabled';
  if (input.publishedScopeCount === 0) return 'no_publication';
  if (input.eligibleOffers > 0) return 'eligible';
  if (
    input.freshLaneObservations > 0 &&
    input.freshLaneOutOfStock === input.freshLaneObservations
  ) {
    return 'verified_unavailable';
  }
  if (input.expiredCandidates > 0) return 'expired_prices';
  if (input.qualifyingCandidates > 0 && input.futureCandidates === input.qualifyingCandidates) {
    return 'future_only';
  }
  return 'no_qualifying_comparison';
}

interface SourceBase {
  sourceId: string | null;
  sourceKey: string;
  storeName: string;
  enabledNow: boolean;
  active: boolean;
  scopes: ShoppingProjection['inventory'];
}

function buildSourceNow(
  base: SourceBase,
  projection: ShoppingProjection,
  todaySlots: readonly Slot[],
  profile: LedgerReadProfile,
  safety: ReadonlyMap<string, OriginSafetyRow>,
): SourceNow {
  const observations =
    base.sourceId === null
      ? []
      : projection.observations.filter((row) => row.sourceId === base.sourceId);
  const activeScopes = [...base.scopes].sort((a, b) => idCompare(a.scopeId, b.scopeId));
  const eligible = observations.filter((row) => row.eligible);
  const fresh = observations.filter((row) => row.age === 'fresh');
  const expired = observations.filter((row) => row.age === 'expired');
  const future = observations.filter((row) => row.age === 'future');
  const freshLane = fresh.filter((row) => row.lane);
  const eligibleOffers = eligible.length;
  const eligibleSellers = new Set(eligible.map((row) => row.sellerId)).size;
  const freshOutOfStock = fresh.filter((row) => row.stock === 'out').length;
  const freshPreorder = fresh.filter((row) => row.stock === 'preorder').length;
  const freshUnknownStock = fresh.filter((row) => row.stock === 'unknown').length;
  const currentObservationsWithPrice = observations.filter((row) => row.priced).length;
  const freshLaneObservations = freshLane.length;
  const freshLaneOutOfStock = freshLane.filter((row) => row.stock === 'out').length;
  const expiredCandidates = expired.filter((row) => row.candidate).length;
  const futureCandidates = future.filter((row) => row.candidate).length;
  const qualifyingCandidates = observations.filter((row) => row.candidate).length;
  const publishedScopeCount = activeScopes.filter((scope) => scope.publicationId !== null).length;
  const nonEmptyBuckets = [fresh.length > 0, expired.length > 0, future.length > 0].filter(Boolean).length;
  const stop = originStopForSource(profile, base.sourceKey, safety);
  const snapshots: SourceSnapshotNow[] = activeScopes.map((scope) => {
    const scopeObs = observations.filter((row) => row.scopeId === scope.scopeId);
    const scopeFresh = scopeObs.filter((row) => row.age === 'fresh').length;
    const scopeExpired = scopeObs.filter((row) => row.age === 'expired').length;
    const scopeFuture = scopeObs.filter((row) => row.age === 'future').length;
    return {
      scopeId: scope.scopeId,
      publicationId: scope.publicationId,
      scheduledFor: scope.scheduledFor,
      publishedAt: scope.publishedAt,
      totalObservations: scopeObs.length,
      freshObservations: scopeFresh,
      expiredObservations: scopeExpired,
      futureObservations: scopeFuture,
      oldestVerifiedAt: minIso(scopeObs.map((row) => row.verifiedAt)),
      newestVerifiedAt: maxIso(scopeObs.map((row) => row.verifiedAt)),
      earliestFreshUntil: minIso(scopeObs.map((row) => row.freshUntil)),
      latestFreshUntil: maxIso(scopeObs.map((row) => row.freshUntil)),
    };
  });
  const todayScopeIds = [
    ...new Set(todaySlots.filter((slot) => slot.sourceKey === base.sourceKey).map((slot) => slot.scopeId)),
  ].sort(idCompare);
  const totalObservations = observations.length;
  const freshObservations = fresh.length;
  return {
    sourceKey: base.sourceKey,
    storeName: base.storeName,
    enabledNow: base.enabledNow,
    active: base.active,
    activeScopeCount: activeScopes.length,
    publishedScopeCount,
    snapshots,
    totalObservations,
    freshObservations,
    expiredObservations: expired.length,
    futureObservations: future.length,
    freshOutOfStock,
    freshPreorder,
    freshUnknownStock,
    currentObservationsWithPrice,
    freshLaneObservations,
    freshLaneOutOfStock,
    expiredCandidates,
    futureCandidates,
    eligibleOffers,
    eligibleSellers,
    oldestVerifiedAt: minIso(observations.map((row) => row.verifiedAt)),
    newestVerifiedAt: maxIso(observations.map((row) => row.verifiedAt)),
    earliestFreshUntil: minIso(observations.map((row) => row.freshUntil)),
    latestFreshUntil: maxIso(observations.map((row) => row.freshUntil)),
    nextExpiryAt: minIso(fresh.map((row) => row.freshUntil)),
    lastPriceVerifiedAt: maxIso(
      observations
        .filter((row) => row.age !== 'future' && row.lane && row.priced)
        .map((row) => row.verifiedAt),
    ),
    nextEligibleExpiryAt: minIso(eligible.map((row) => row.freshUntil)),
    eligibleOldestVerifiedAt: minIso(eligible.map((row) => row.verifiedAt)),
    eligibleNewestVerifiedAt: maxIso(eligible.map((row) => row.verifiedAt)),
    lastEligibleExpiryAt: maxIso(eligible.map((row) => row.freshUntil)),
    shoppingState: shoppingStateFor({
      active: base.active,
      enabledNow: base.enabledNow,
      publishedScopeCount,
      eligibleOffers,
      qualifyingCandidates,
      freshLaneObservations,
      freshLaneOutOfStock,
      expiredCandidates,
      futureCandidates,
    }),
    mixedAge: nonEmptyBuckets >= 2,
    originStopNow: stop.originStopNow,
    originStopReason: stop.originStopReason,
    todayScopeIds,
    coverageState:
      totalObservations === 0
        ? 'none'
        : freshObservations === totalObservations
          ? 'all'
          : 'partial',
  };
}

function buildSources(
  projection: ShoppingProjection,
  todaySlots: readonly Slot[],
  allSlots: readonly CalendarSlot[],
  reviewQueue: OutstandingReviews,
  profile: LedgerReadProfile,
  safety: ReadonlyMap<string, OriginSafetyRow>,
  extraSourceHints: ReadonlyMap<string, { storeName: string; enabled: boolean }> = new Map(),
): SourceNow[] {
  const bases = new Map<string, SourceBase>();
  for (const scope of projection.inventory) {
    let base = bases.get(scope.sourceKey);
    if (!base) {
      base = {
        sourceId: scope.sourceId,
        sourceKey: scope.sourceKey,
        storeName: scope.storeName,
        enabledNow: scope.sourceEnabled,
        active: true,
        scopes: [],
      };
      bases.set(scope.sourceKey, base);
    }
    base.scopes.push(scope);
  }
  const hints = new Map<string, { storeName: string; enabled: boolean }>();
  for (const slot of allSlots) {
    hints.set(slot.sourceKey, {
      storeName: slot.storeName ?? slot.sourceKey,
      enabled: slot.enabled,
    });
  }
  for (const [sourceKey, hint] of hints) {
    if (bases.has(sourceKey)) continue;
    bases.set(sourceKey, {
      sourceId: null,
      sourceKey,
      storeName: hint.storeName,
      enabledNow: hint.enabled,
      active: false,
      scopes: [],
    });
  }
  for (const item of reviewQueue.items) {
    if (bases.has(item.sourceKey)) continue;
    const hint = extraSourceHints.get(item.sourceKey);
    bases.set(item.sourceKey, {
      sourceId: null,
      sourceKey: item.sourceKey,
      storeName: hint?.storeName ?? item.sourceKey,
      enabledNow: hint?.enabled ?? false,
      active: false,
      scopes: [],
    });
  }
  return [...bases.values()]
    .sort((a, b) => (a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0))
    .map((base) => buildSourceNow(base, projection, todaySlots, profile, safety));
}

function countVerifiedSources(projection: ShoppingProjection): {
  verifiedSources: number;
  fullyVerifiedSources: number;
} {
  const bySource = new Map<string, ClassifiedObservation[]>();
  for (const observation of projection.observations) {
    const list = bySource.get(observation.sourceId) ?? [];
    list.push(observation);
    bySource.set(observation.sourceId, list);
  }
  let verified = 0;
  let fully = 0;
  for (const rows of bySource.values()) {
    if (rows.some((row) => row.age === 'fresh')) verified += 1;
    if (rows.length > 0 && rows.every((row) => row.age === 'fresh')) fully += 1;
  }
  return { verifiedSources: verified, fullyVerifiedSources: fully };
}

async function assertLedgerIdentity(tx: Executor, profile: LedgerReadProfile): Promise<void> {
  let profileRows: string[];
  try {
    const result = await sql<{ profile: string }>`
      select profile from ledger_identity where singleton and schema_contract = ${LEDGER_SCHEMA_CONTRACT}
    `.execute(tx);
    profileRows = result.rows.map((row) => row.profile);
  } catch {
    throw new ReadError('READ_UNAVAILABLE', 'ledger identity unavailable');
  }
  if (profileRows.length !== 1) throw new ReadError('READ_UNAVAILABLE', 'ledger identity missing');
  if (profileRows[0] !== profile.kind) {
    throw new ReadError('READ_INCONSISTENT', 'ledger profile mismatch');
  }
}

async function loadOutstandingReviews(
  tx: Executor,
  marketKey: string,
  origin: ScheduleOrigin,
): Promise<OutstandingReviews> {
  const result = await sql<{
    interpretation_id: string;
    run_id: string;
    scope_id: string;
    local_date: string;
    source_key: string;
    hold_reasons: unknown;
    hard_reasons: unknown;
    total: number;
  }>`
    select i.id::text as interpretation_id, i.run_id::text as run_id,
      r.scope_id::text as scope_id, to_char(r.local_date, 'YYYY-MM-DD') as local_date,
      src.key as source_key,
      i.quality_report->'holdReasons' as hold_reasons,
      i.quality_report->'hardReasons' as hard_reasons,
      count(*) over()::int as total
    from interpretation i
    join run r on r.id = i.run_id
    join scope sc on sc.id = r.scope_id
    join market m on m.id = sc.market_id
    join source src on src.id = sc.source_id
    where m.key = ${marketKey}
      and r.acquisition_origin = ${origin}
      and r.local_date is not null
      and i.state = 'review_required'
      and not exists (
        select 1 from ledger_decision d
        where d.prior_interpretation_id = i.id
          and d.action in ('approve','reject','correct','replay')
      )
      and not exists (
        select 1 from interpretation successor where successor.supersedes_id = i.id
      )
    order by r.local_date asc, src.key collate "C" asc, i.id asc
    limit 50
  `.execute(tx);
  const total = result.rows.length > 0 ? Number(result.rows[0]?.total ?? 0) : 0;
  const items: ReviewItem[] = result.rows.map((row) => {
    const hold = Array.isArray(row.hold_reasons) ? row.hold_reasons : [];
    const hard = Array.isArray(row.hard_reasons) ? row.hard_reasons : [];
    const values = hold.length > 0 ? hold : hard;
    return {
      sourceKey: row.source_key,
      scopeId: String(row.scope_id),
      localDate: row.local_date,
      runId: String(row.run_id),
      interpretationId: String(row.interpretation_id),
      reasons: reasonsFromValues(values),
    };
  });
  return { total, items, hasMore: total > items.length };
}

function cloneMarket(market: MarketDto): MarketDto {
  return {
    key: market.key,
    country: market.country,
    region: market.region,
    displayName: market.displayName,
    tz: market.tz,
  };
}

function cloneCoverage(coverage: CoverageDto): CoverageDto {
  return {
    asOf: coverage.asOf,
    dataMode: coverage.dataMode,
    configuredSources: coverage.configuredSources,
    publishedSources: coverage.publishedSources,
    freshSources: coverage.freshSources,
    eligibleSellers: coverage.eligibleSellers,
  };
}

function fixtureNotices(dataMode: DataMode): Notice[] {
  const notices: Notice[] = [];
  const modeNotice = dataModeNotice(dataMode);
  if (modeNotice) notices.push({ code: 'DATA_MODE', label: modeNotice });
  const label =
    dataMode === 'saved-source-example'
      ? 'Saved-source example — no live schedule'
      : dataMode === 'synthetic-example'
        ? 'Synthetic example — no live schedule'
        : 'Fixture ledger — no live schedule';
  notices.push({ code: 'FIXTURE_NO_SCHEDULE', label });
  return notices;
}

function scheduledNotices(
  profile: LedgerReadProfile,
  dataMode: DataMode,
  scheduleMode: OperationReport['scheduleMode'],
): Notice[] {
  const notices: Notice[] = [];
  if (profile.kind === 'simulation') {
    notices.push({
      code: 'SIMULATION_CALENDAR',
      label: 'Simulation — test calendar, not live observations',
    });
  }
  const modeNotice = dataModeNotice(dataMode);
  if (modeNotice) notices.push({ code: 'DATA_MODE', label: modeNotice });
  if (scheduleMode === 'not-enrolled') {
    notices.push({
      code: 'NO_ENROLLED_SCHEDULE',
      label: 'No enrolled schedule for the selected dates.',
    });
  }
  return notices;
}

function sortSlots(slots: Slot[]): Slot[] {
  return slots.sort(
    (a, b) =>
      (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : 0) ||
      (a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0) ||
      idCompare(a.scopeId, b.scopeId) ||
      idCompare(a.enrollmentId, b.enrollmentId) ||
      (a.slotKey < b.slotKey ? -1 : a.slotKey > b.slotKey ? 1 : 0),
  );
}

async function readOperationProjectionInternal(
  tx: Executor,
  context: ReadContext,
  profile: LedgerReadProfile,
  input: OperationReportInput,
): Promise<OperationReport> {
  const requestedInput = input.requestedRange ? validateDateRange(input.requestedRange) : undefined;
  await assertLedgerIdentity(tx, profile);
  const projection = await loadShoppingProjection(tx, { context, marketKey: input.marketKey });
  let localToday: string;
  try {
    localToday = await localDateAt(tx, projection.market.tz, context.asOf);
  } catch {
    throw new ReadError('READ_INCONSISTENT', 'local date unavailable');
  }
  const ranges = normalizeReportRanges(localToday, requestedInput);
  const market = cloneMarket(projection.market);
  const coverage = cloneCoverage(projection.coverage);
  const verified = countVerifiedSources(projection);

  const invalidLinkNotices: Notice[] =
    projection.diagnostics.invalidLinks > 0
      ? [
          {
            code: 'INVALID_PUBLIC_LINK',
            label: `Excluded ${projection.diagnostics.invalidLinks} observation(s) with an invalid public link.`,
          },
        ]
      : [];

  if (profile.kind === 'fixture') {
    const safety = new Map<string, OriginSafetyRow>();
    const queue: OutstandingReviews = { total: 0, items: [], hasMore: false };
    const sources = buildSources(projection, [], [], queue, profile, safety);
    const periodOptions = { today: localToday, includeClosedCalendarDates: false };
    const selected = summarizePeriod([], ranges.requested, periodOptions);
    const rolling30 = summarizeRolling30([], ranges.rolling, periodOptions);
    return {
      schemaVersion: 1,
      ledgerMode: 'fixture',
      asOf: iso(context.asOf),
      dataMode: context.dataMode,
      market,
      localToday,
      scheduleMode: 'fixture-no-schedule',
      shopping: {
        coverage,
        denominator: 'market-active-enabled-sources',
        verifiedSources: verified.verifiedSources,
        fullyVerifiedSources: verified.fullyVerifiedSources,
        sources,
      },
      range: { from: ranges.requested.from, to: ranges.requested.to },
      slots: [],
      today: { localDate: localToday, slots: [] },
      selected,
      rolling30,
      outstandingReviews: queue,
      notices: [...fixtureNotices(context.dataMode), ...invalidLinkNotices],
    };
  }

  const origin = profile.scheduleOrigin;
  const allCalendarSlots: CalendarSlot[] = [];
  for (const span of ranges.merged) {
    try {
      const slots = await listExpectedSlots(tx, {
        from: span.from,
        to: span.to,
        asOf: context.asOf,
        marketKey: projection.market.key,
      });
      for (const slot of slots) {
        if (slot.timezone !== projection.market.tz) {
          throw new ReadError('READ_INCONSISTENT', 'enrollment timezone does not match market');
        }
      }
      allCalendarSlots.push(...slots);
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError('READ_INCONSISTENT', 'calendar schedule is inconsistent');
    }
  }
  const scheduleMode: OperationReport['scheduleMode'] =
    allCalendarSlots.length > 0 ? 'enrolled' : 'not-enrolled';
  const safety = await loadOriginSafety(tx);
  const reviewQueue = await loadOutstandingReviews(tx, projection.market.key, origin);
  const inventoryKeys = new Set(projection.inventory.map((scope) => scope.sourceKey));
  const slotKeys = new Set(allCalendarSlots.map((slot) => slot.sourceKey));
  const missingSourceKeys = [
    ...new Set(
      reviewQueue.items
        .map((item) => item.sourceKey)
        .filter((key) => !inventoryKeys.has(key) && !slotKeys.has(key)),
    ),
  ];
  const extraSourceHints = new Map<string, { storeName: string; enabled: boolean }>();
  if (missingSourceKeys.length > 0) {
    const sourceRows = await sql<{ key: string; store_name: string; enabled: boolean }>`
      select key, store_name, enabled from source where key = any(${missingSourceKeys}::text[])
    `.execute(tx);
    for (const row of sourceRows.rows) {
      extraSourceHints.set(row.key, { storeName: row.store_name, enabled: row.enabled });
    }
  }

  let wireSlots: Slot[] = [];
  if (allCalendarSlots.length > 0) {
    const facts = await loadDailyFacts(tx, {
      slots: allCalendarSlots,
      origin,
      asOf: context.asOf,
    });
    if (facts.slots.length !== allCalendarSlots.length) {
      throw new ReadError('READ_INCONSISTENT', 'calendar facts cardinality mismatch');
    }
    const summaries = facts.slots.map((slotFacts) =>
      summarizeSlot(slotFacts, facts.policyTransitions, context.asOf, facts.originTransitions),
    );
    wireSlots = sortSlots(
      summaries.map((summary) => buildOperationSlot(summary, { profile, originSafety: safety })),
    );
  }
  const todaySlots = wireSlots.filter((slot) => slot.localDate === localToday);
  const selected = summarizePeriod(wireSlots, ranges.requested, { today: localToday });
  const rolling30 = summarizeRolling30(wireSlots, ranges.rolling, { today: localToday });
  const sources = buildSources(
    projection,
    todaySlots,
    allCalendarSlots,
    reviewQueue,
    profile,
    safety,
    extraSourceHints,
  );
  const slots = wireSlots.filter(
    (slot) => slot.localDate >= ranges.requested.from && slot.localDate < ranges.requested.to,
  );
  return {
    schemaVersion: 1,
    ledgerMode: profile.kind,
    asOf: iso(context.asOf),
    dataMode: context.dataMode,
    market,
    localToday,
    scheduleMode,
    shopping: {
      coverage,
      denominator: 'market-active-enabled-sources',
      verifiedSources: verified.verifiedSources,
      fullyVerifiedSources: verified.fullyVerifiedSources,
      sources,
    },
    range: { from: ranges.requested.from, to: ranges.requested.to },
    slots,
    today: { localDate: localToday, slots: todaySlots },
    selected,
    rolling30,
    outstandingReviews: reviewQueue,
    notices: [...scheduledNotices(profile, context.dataMode, scheduleMode), ...invalidLinkNotices],
  };
}

export async function readOperationProjection(
  tx: Executor,
  input: OperationReportInput,
): Promise<OperationReport> {
  const context = resolveInputContext(input);
  const profile = resolveInputProfile(input);
  return readOperationProjectionInternal(tx, context, profile, input);
}

export async function getOperationCoverageInSnapshot(
  tx: Executor,
  input: OperationReportInput,
): Promise<OperationReport> {
  const context = resolveInputContext(input);
  const profile = resolveInputProfile(input);
  return readOperationProjectionInternal(tx, context, profile, input);
}

export async function getOperationCoverage(
  db: Db,
  input: OperationReportInput,
): Promise<OperationReport> {
  const context = resolveInputContext(input);
  const profile = resolveInputProfile(input);
  return withReadSnapshot(db, (tx) =>
    readOperationProjectionInternal(tx, context, profile, input),
  );
}

export { renderOperationBrief } from './render-coverage.js';
