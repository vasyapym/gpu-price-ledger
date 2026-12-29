import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeReportRanges,
  parseRequestedRange,
  summarizePeriod,
  summarizeRolling30,
  type Slot,
} from '../src/domain/operation-coverage.ts';
import { renderCoveragePage } from '../src/domain/render-coverage.ts';
import { createSimulationScenario } from './helpers/scenario.ts';

type SlotOverrides = Omit<Partial<Slot>, 'flags' | 'measures'> & {
  flags?: Partial<Slot['flags']>;
  measures?: Partial<Slot['measures']>;
};

function makeSlot(localDate: string, sourceKey: string, overrides: SlotOverrides = {}): Slot {
  const base: Slot = {
    enrollmentId: '1',
    scopeId: sourceKey === 'S' ? '1' : '2',
    sourceKey,
    policyId: '1',
    localDate,
    timezone: 'Europe/Moscow',
    slotKey: `${localDate}T00:00:00.000Z`,
    opensAt: `${localDate}T06:00:00.000Z`,
    closesAt: `${localDate}T21:00:00.000Z`,
    versions: {
      boundaryVersion: 1,
      boundaryDigest: 'a'.repeat(64),
      adapterBuild: 'test@1',
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: 3,
    },
    window: 'closed',
    acquisition: 'complete',
    decision: 'accepted',
    publication: 'on-time',
    display: { code: 'PUBLISHED_ON_TIME', label: 'Published on time' },
    attemptCount: 1,
    latestRunId: '1',
    latestReason: { code: 'PUBLISHED', label: 'Published' },
    attempts: [],
    counters: {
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
    },
    acquisitionRunId: '1',
    acquisitionStartedAt: `${localDate}T06:00:00.000Z`,
    acquisitionCompletedAt: `${localDate}T06:05:00.000Z`,
    originalInterpretationId: '10',
    originalInterpretationState: 'accepted',
    effectiveInterpretationId: '10',
    firstPublication: {
      publicationId: '100',
      interpretationId: '10',
      runId: '1',
      publishedAt: `${localDate}T06:06:00.000Z`,
    },
    acceptedPublication: {
      publicationId: '100',
      interpretationId: '10',
      runId: '1',
      publishedAt: `${localDate}T06:06:00.000Z`,
    },
    latestCandidate: null,
    publicationCount: 1,
    supersededPublicationCount: 0,
    decisionReasons: [],
    outstandingReviewIds: [],
    flags: {
      enabledNow: true,
      disabledDuringWindow: 'none',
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
    measures: {
      completeInWindow: true,
      firstPublishedInWindow: true,
      acceptedNow: true,
    },
  };
  return {
    ...base,
    ...overrides,
    flags: { ...base.flags, ...(overrides.flags ?? {}) },
    measures: { ...base.measures, ...(overrides.measures ?? {}) },
  };
}

function emptySlot(localDate: string, sourceKey: string, window: Slot['window'] = 'closed'): Slot {
  return makeSlot(localDate, sourceKey, {
    window,
    acquisition: 'none',
    decision: 'none',
    publication: 'none',
    display: window === 'closed'
      ? { code: 'NO_RECORDED_ATTEMPT', label: 'No recorded attempt' }
      : window === 'open'
        ? { code: 'DUE', label: 'Open — no attempt yet' }
        : { code: 'UPCOMING', label: 'Upcoming' },
    attemptCount: 0,
    latestRunId: null,
    latestReason: null,
    acquisitionRunId: null,
    acquisitionStartedAt: null,
    acquisitionCompletedAt: null,
    originalInterpretationId: null,
    originalInterpretationState: null,
    effectiveInterpretationId: null,
    firstPublication: null,
    acceptedPublication: null,
    publicationCount: 0,
    flags: {
      hasHistoricalDelivery: false,
    },
    measures: { completeInWindow: false, firstPublishedInWindow: false, acceptedNow: false },
  });
}

function failedSlot(localDate: string, sourceKey: string): Slot {
  return makeSlot(localDate, sourceKey, {
    acquisition: 'failed',
    decision: 'none',
    publication: 'none',
    display: { code: 'FAILED', label: 'Failed' },
    latestReason: { code: 'TIMEOUT', label: 'Request timed out' },
    acquisitionRunId: '7',
    acquisitionStartedAt: '2031-03-03T06:00:00.000Z',
    acquisitionCompletedAt: null,
    originalInterpretationId: null,
    originalInterpretationState: null,
    effectiveInterpretationId: null,
    firstPublication: null,
    acceptedPublication: null,
    publicationCount: 0,
    flags: { hasHistoricalDelivery: false },
    measures: { completeInWindow: false, firstPublishedInWindow: false, acceptedNow: false },
  });
}

function quarantinedIncompleteSlot(localDate: string, sourceKey: string): Slot {
  return makeSlot(localDate, sourceKey, {
    acquisition: 'incomplete',
    decision: 'quarantined',
    publication: 'none',
    display: { code: 'QUARANTINED', label: 'Quarantined' },
    latestReason: { code: 'HARD_GATE', label: 'Required validation failed' },
    acquisitionCompletedAt: null,
    originalInterpretationState: 'quarantined',
    effectiveInterpretationId: '20',
    firstPublication: null,
    acceptedPublication: null,
    publicationCount: 0,
    decisionReasons: [{ code: 'REGION_MISMATCH', label: 'Wrong market region' }],
    flags: { hasHistoricalDelivery: false },
    measures: { completeInWindow: false, firstPublishedInWindow: false, acceptedNow: false },
  });
}

test('period math for the 14-slot scenario and rolling target thresholds', () => {
  const slots: Slot[] = [
    makeSlot('2031-03-01', 'S', { enrollmentId: '1' }),
    makeSlot('2031-03-01', 'T', { enrollmentId: '2' }),
    emptySlot('2031-03-02', 'S'),
    emptySlot('2031-03-02', 'T'),
    failedSlot('2031-03-03', 'S'),
    makeSlot('2031-03-03', 'T', { enrollmentId: '2' }),
    makeSlot('2031-03-04', 'S', { enrollmentId: '1' }),
    quarantinedIncompleteSlot('2031-03-04', 'T'),
    makeSlot('2031-03-05', 'S', {
      enrollmentId: '1',
      publication: 'late',
      display: { code: 'PUBLISHED_LATE', label: 'Published late' },
      measures: { completeInWindow: true, firstPublishedInWindow: false, acceptedNow: true },
    }),
    makeSlot('2031-03-05', 'T', { enrollmentId: '2' }),
    makeSlot('2031-03-06', 'S', { enrollmentId: '1' }),
    makeSlot('2031-03-06', 'T', {
      enrollmentId: '2',
      flags: { corrected: true },
      publicationCount: 2,
      supersededPublicationCount: 1,
    }),
    makeSlot('2031-03-07', 'S', {
      enrollmentId: '1',
      attemptCount: 2,
      attempts: [
        {
          runId: '10',
          attempt: 1,
          status: 'failed',
          reason: { code: 'TIMEOUT', label: 'Request timed out' },
          retryableAtFailure: true,
          startedAt: '2031-03-07T06:00:00.000Z',
          acquisitionCompletedAt: null,
          finishedAt: '2031-03-07T06:01:00.000Z',
          completedInWindow: false,
          initialInterpretationId: null,
          initialInterpretationState: null,
          initialPublicationId: null,
          initialPublishedAt: null,
          counters: {
            reservations: 1,
            outcomes: 1,
            captured: 0,
            transportErrors: 1,
            httpErrors: 0,
            blocked: 0,
            invalidResponses: 0,
            late: 0,
            notSent: 0,
            unknown: 0,
            pendingReservations: 0,
          },
        },
        {
          runId: '11',
          attempt: 2,
          status: 'completed',
          reason: { code: 'PUBLISHED', label: 'Published' },
          retryableAtFailure: false,
          startedAt: '2031-03-07T06:05:00.000Z',
          acquisitionCompletedAt: '2031-03-07T06:06:00.000Z',
          finishedAt: '2031-03-07T06:06:00.000Z',
          completedInWindow: true,
          initialInterpretationId: '11',
          initialInterpretationState: 'accepted',
          initialPublicationId: '110',
          initialPublishedAt: '2031-03-07T06:07:00.000Z',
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
        },
      ],
    }),
    makeSlot('2031-03-07', 'T', { enrollmentId: '2' }),
    emptySlot('2031-03-08', 'S', 'open'),
    emptySlot('2031-03-08', 'T', 'open'),
  ];
  const selected = summarizePeriod(slots, { from: '2031-03-01', to: '2031-03-08' }, { today: '2031-03-08' });
  assert.equal(selected.expectedClosedSlots, 14);
  assert.equal(selected.completeAcquisitions, 10);
  assert.equal(selected.onTimePublications, 9);
  assert.equal(selected.acceptedHistory, 10);
  assert.equal(selected.publicationRateBps, 6429);
  assert.equal(selected.attemptedSlots, 12);
  assert.equal(selected.noRecordedAttemptSlots, 2);
  assert.equal(selected.totalAttempts, 13);
  assert.equal(selected.retriedSlots, 1);
  assert.equal(selected.lateFirstPublications, 1);
  assert.equal(selected.correctedSlots, 1);
  assert.equal(selected.coveredDateCount, 7);
  assert.equal(selected.firstCoveredDate, '2031-03-01');
  assert.equal(selected.lastCoveredDate, '2031-03-07');
  assert.equal(selected.expectedSlots, 14);
  assert.equal(selected.closedCalendarDates, 7);
  const s = selected.bySource.find((row) => row.sourceKey === 'S')!;
  const t = selected.bySource.find((row) => row.sourceKey === 'T')!;
  assert.deepEqual(
    [s.expectedClosedSlots, s.completeAcquisitions, s.onTimePublications, s.acceptedHistory],
    [7, 5, 4, 5],
  );
  assert.deepEqual(
    [t.expectedClosedSlots, t.completeAcquisitions, t.onTimePublications, t.acceptedHistory],
    [7, 5, 5, 5],
  );
  assert.equal(s.totalAttempts, 7);
  assert.equal(t.totalAttempts, 6);
  assert.equal(s.attemptedSlots, 6);
  assert.equal(t.attemptedSlots, 6);
  // General arithmetic invariants
  assert.equal(selected.attemptedSlots + selected.noRecordedAttemptSlots, selected.expectedClosedSlots);
  assert.equal(
    selected.onTimePublications + selected.lateFirstPublications + selected.noHistoricalDeliverySlots,
    selected.expectedClosedSlots,
  );
  assert.equal(
    selected.bySource.reduce((sum, row) => sum + row.expectedClosedSlots, 0),
    selected.expectedClosedSlots,
  );
  assert.equal(
    selected.bySource.reduce((sum, row) => sum + row.onTimePublications, 0),
    selected.onTimePublications,
  );
  assert.ok(selected.retriedSlots <= selected.attemptedSlots);

  const rolling = summarizeRolling30(slots, { from: '2031-02-06', to: '2031-03-08' }, { today: '2031-03-08' });
  assert.equal(rolling.expectedClosedSlots, 14);
  assert.equal(rolling.coveredDateCount, 7);
  assert.equal(rolling.fullWindow, false);
  assert.equal(rolling.targetState, 'partial');
  assert.equal(rolling.publicationRateBps, 6429);

  // 30 enrolled dates: 57/60 is exactly 95% met; 56/60 is below.
  const thirtyDates = Array.from({ length: 30 }, (_, index) =>
    `2031-01-${String(index + 1).padStart(2, '0')}`,
  );
  const metSlots: Slot[] = [];
  for (const [dateIndex, date] of thirtyDates.entries()) {
    for (const sourceKey of ['S', 'T']) {
      const slotIndex = dateIndex * 2 + (sourceKey === 'S' ? 0 : 1);
      metSlots.push(
        makeSlot(date, sourceKey, {
          measures:
            slotIndex < 57
              ? { completeInWindow: true, firstPublishedInWindow: true, acceptedNow: true }
              : { completeInWindow: true, firstPublishedInWindow: false, acceptedNow: true },
        }),
      );
    }
  }
  const met = summarizeRolling30(metSlots, { from: '2031-01-01', to: '2031-01-31' }, { today: '2031-01-31' });
  assert.equal(met.fullWindow, true);
  assert.equal(met.targetState, 'met');
  assert.equal(met.publicationRateBps, 9500);
  const belowSlots = metSlots.map((slot, index) =>
    index === 56
      ? { ...slot, measures: { completeInWindow: true, firstPublishedInWindow: false, acceptedNow: true } }
      : slot,
  );
  const below = summarizeRolling30(belowSlots, { from: '2031-01-01', to: '2031-01-31' }, { today: '2031-01-31' });
  assert.equal(below.targetState, 'below');
  assert.equal(below.publicationRateBps, 9333);

  // 29 enrolled dates at 100% remain partial.
  const partialSlots = metSlots
    .filter((slot) => slot.localDate <= '2031-01-29')
    .map((slot) => ({
      ...slot,
      measures: { completeInWindow: true, firstPublishedInWindow: true, acceptedNow: true },
    }));
  const partial = summarizeRolling30(partialSlots, { from: '2031-01-01', to: '2031-01-31' }, { today: '2031-01-31' });
  assert.equal(partial.coveredDateCount, 29);
  assert.equal(partial.publicationRateBps, 10000);
  assert.equal(partial.targetState, 'partial');
});

test('range parser and normalization reject malformed/unbounded ranges', () => {
  assert.deepEqual(parseRequestedRange(undefined, undefined), undefined);
  assert.deepEqual(parseRequestedRange('2031-03-01', '2031-03-08'), { from: '2031-03-01', to: '2031-03-08' });
  assert.deepEqual(parseRequestedRange('2031-02-06', '2031-03-08'), {
    from: '2031-02-06',
    to: '2031-03-08',
  });
  assert.throws(() => parseRequestedRange('2031-03-01', undefined), /range|date|from and to/i);
  assert.throws(() => parseRequestedRange('2031-02-29', '2031-03-01'), /date/i);
  assert.throws(() => parseRequestedRange('2031-03-08', '2031-03-08'), /range/i);
  assert.throws(() => parseRequestedRange('2031-03-08', '2031-03-01'), /range/i);
  assert.throws(() => parseRequestedRange('2031-02-05', '2031-03-08'), /range/i);
  const defaultRanges = normalizeReportRanges('2031-03-08');
  assert.deepEqual(defaultRanges.requested, { from: '2031-03-01', to: '2031-03-08' });
  assert.deepEqual(defaultRanges.rolling, { from: '2031-02-06', to: '2031-03-08' });
  assert.deepEqual(defaultRanges.today, { from: '2031-03-08', to: '2031-03-09' });
  assert.deepEqual(defaultRanges.merged, [{ from: '2031-02-06', to: '2031-03-09' }]);
  const includeToday = normalizeReportRanges('2031-03-08', { from: '2031-03-08', to: '2031-03-09' });
  assert.deepEqual(includeToday.requested, { from: '2031-03-08', to: '2031-03-09' });
  assert.throws(
    () => normalizeReportRanges('2031-03-08', { from: '2031-03-08', to: '2031-03-10' }),
    /range/i,
  );
  // A disjoint older range uses its own bounded span, not rolling..today.
  const disjoint = normalizeReportRanges('2031-03-08', { from: '2030-01-01', to: '2030-01-31' });
  assert.equal(disjoint.merged.length, 2);
  assert.deepEqual(disjoint.merged[0], { from: '2030-01-01', to: '2030-01-31' });
});

test('simulation operation report: held queue -> approvals -> closed D1 -> disabled source', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T05:00:00.000Z' });
  try {
    const enrolled = await scenario.enroll('2031-03-01');
    assert.equal(enrolled.items.length, 2);
    scenario.setClock('2031-03-01T06:05:00.000Z');
    const collected = await scenario.collect();
    assert.equal(collected.results.length, 2);
    assert.ok(collected.results.every((row) => row.status === 'review_required'));
    const bySource = new Map(collected.results.map((row) => [row.sourceKey, row]));
    const citilinkRoot = bySource.get('citilink')!.interpretationId!;
    const regardRoot = bySource.get('regard')!.interpretationId!;

    // Before approval: open slots, actionable holds, N=0 and not measured.
    const held = await scenario.report('2031-03-01T06:30:00.000Z', {
      from: '2031-03-01',
      to: '2031-03-02',
    });
    assert.equal(held.schemaVersion, 1);
    assert.equal(held.ledgerMode, 'simulation');
    assert.equal(held.scheduleMode, 'enrolled');
    assert.equal(held.localToday, '2031-03-01');
    assert.equal(held.slots.length, 2);
    assert.equal(held.today.slots.length, 2);
    assert.equal(held.selected.expectedClosedSlots, 0);
    assert.equal(held.selected.publicationRateBps, null);
    assert.equal(held.rolling30.targetState, 'not-measured');
    assert.equal(held.outstandingReviews.total, 2);
    assert.equal(held.outstandingReviews.hasMore, false);
    assert.deepEqual(
      held.outstandingReviews.items.map((item) => item.sourceKey),
      ['citilink', 'regard'],
    );
    assert.ok(held.outstandingReviews.items.every((item) => item.reasons.length > 0));
    for (const slot of held.slots) {
      assert.equal(slot.window, 'open');
      assert.equal(slot.acquisition, 'complete');
      assert.equal(slot.decision, 'review-required');
      assert.equal(slot.publication, 'none');
      assert.equal(slot.measures.completeInWindow, true);
      assert.equal(slot.measures.firstPublishedInWindow, false);
      assert.equal(slot.measures.acceptedNow, false);
      assert.equal(slot.flags.hasOutstandingReview, true);
      assert.ok(slot.outstandingReviewIds.length === 1);
      assert.equal(slot.attemptCount, 1);
      assert.equal(slot.attempts[0]?.counters.reservations, 4);
      assert.equal(slot.attempts[0]?.counters.outcomes, 4);
      assert.equal(slot.attempts[0]?.counters.captured, 4);
      assert.equal(slot.attempts[0]?.counters.pendingReservations, 0);
      assert.equal(slot.attempts[0]?.status, 'completed');
      assert.equal(slot.versions.expectedRequests, 4);
      assert.equal(slot.opensAt, '2031-03-01T06:00:00.000Z');
      assert.equal(slot.closesAt, '2031-03-01T21:00:00.000Z');
      assert.equal(slot.slotKey, '2031-02-28T21:00:00.000Z');
    }
    assert.ok(held.notices.some((notice) => notice.code === 'SIMULATION_CALENDAR'));

    // Approve regard first: queue shrinks by one; approved slot now accepted and historical.
    scenario.setClock('2031-03-01T06:10:00.000Z');
    const approvedRegard = await scenario.approve(regardRoot);
    assert.equal(approvedRegard.status, 'published');
    const half = await scenario.report('2031-03-01T06:30:00.000Z', {
      from: '2031-03-01',
      to: '2031-03-02',
    });
    assert.equal(half.outstandingReviews.total, 1);
    assert.equal(half.outstandingReviews.items[0]?.sourceKey, 'citilink');
    const regardSlot = half.slots.find((slot) => slot.sourceKey === 'regard')!;
    assert.equal(regardSlot.decision, 'accepted');
    assert.equal(regardSlot.publication, 'on-time');
    assert.equal(regardSlot.flags.hasOutstandingReview, false);
    assert.equal(regardSlot.flags.approvedLater, true);
    assert.equal(regardSlot.originalInterpretationState, 'review_required');
    assert.notEqual(regardSlot.originalInterpretationId, regardSlot.effectiveInterpretationId);
    assert.ok(regardSlot.firstPublication);
    assert.ok(regardSlot.acceptedPublication);
    assert.equal(regardSlot.publicationCount, 1);
    assert.equal(regardSlot.measures.acceptedNow, true);
    assert.equal(half.shopping.coverage.freshSources, 1);
    assert.equal(half.shopping.coverage.eligibleSellers, 1);

    const approvedCitilink = await scenario.approve(citilinkRoot);
    assert.equal(approvedCitilink.status, 'published');

    // After D1 closes: N=2 A=B=C=2, on-time 100%, rolling partial.
    const closed = await scenario.report('2031-03-01T21:00:00.000Z', {
      from: '2031-03-01',
      to: '2031-03-02',
    });
    assert.equal(closed.localToday, '2031-03-02');
    assert.equal(closed.selected.expectedClosedSlots, 2);
    assert.equal(closed.selected.completeAcquisitions, 2);
    assert.equal(closed.selected.onTimePublications, 2);
    assert.equal(closed.selected.acceptedHistory, 2);
    assert.equal(closed.selected.publicationRateBps, 10000);
    assert.deepEqual(closed.selected.closedDates, ['2031-03-01']);
    assert.equal(closed.rolling30.coveredDateCount, 1);
    assert.equal(closed.rolling30.targetState, 'partial');
    assert.equal(closed.today.slots.length, 2);
    assert.ok(closed.today.slots.every((slot) => slot.window === 'upcoming'));
    assert.equal(closed.outstandingReviews.total, 0);
    assert.equal(closed.shopping.coverage.configuredSources, 2);
    assert.equal(closed.shopping.coverage.publishedSources, 2);
    assert.equal(closed.shopping.coverage.freshSources, 2);
    assert.equal(closed.shopping.coverage.eligibleSellers, 2);
    assert.equal(closed.shopping.verifiedSources, 2);
    assert.equal(closed.shopping.fullyVerifiedSources, 2);
    const sourceRegard = closed.shopping.sources.find((source) => source.sourceKey === 'regard')!;
    assert.equal(sourceRegard.shoppingState, 'eligible');
    assert.equal(sourceRegard.mixedAge, false);
    assert.equal(sourceRegard.originStopNow, false);
    assert.equal(sourceRegard.coverageState, 'all');
    assert.equal(sourceRegard.totalObservations, 4);
    assert.equal(sourceRegard.freshObservations, 4);
    assert.ok(sourceRegard.nextEligibleExpiryAt);
    assert.ok(sourceRegard.lastPriceVerifiedAt);
    assert.deepEqual(sourceRegard.todayScopeIds.length, 1);
    assert.equal(sourceRegard.snapshots.length, 1);
    assert.equal(sourceRegard.publishedScopeCount, 1);

    // Disable citilink after the slot closed: shopping drops it now, historical C unchanged.
    scenario.setClock('2031-03-02T01:00:00.000Z');
    await scenario.disable('citilink');
    const disabled = await scenario.report('2031-03-02T01:00:00.000Z', {
      from: '2031-03-01',
      to: '2031-03-02',
    });
    assert.equal(disabled.shopping.coverage.configuredSources, 1);
    assert.equal(disabled.shopping.coverage.publishedSources, 1);
    assert.equal(disabled.shopping.coverage.freshSources, 1);
    assert.equal(disabled.shopping.coverage.eligibleSellers, 1);
    assert.equal(disabled.selected.acceptedHistory, 2);
    assert.equal(disabled.selected.onTimePublications, 2);
    const sourceCitilink = disabled.shopping.sources.find((source) => source.sourceKey === 'citilink')!;
    assert.equal(sourceCitilink.shoppingState, 'disabled');
    assert.equal(sourceCitilink.active, true);
    assert.equal(sourceCitilink.totalObservations, 0);
    assert.equal(sourceCitilink.activeScopeCount, 1);
    assert.equal(sourceCitilink.publishedScopeCount, 0);
    const historicalCitilinkSlot = disabled.slots.find((slot) => slot.sourceKey === 'citilink')!;
    assert.equal(historicalCitilinkSlot.decision, 'accepted');
    assert.equal(historicalCitilinkSlot.measures.acceptedNow, true);
    assert.equal(historicalCitilinkSlot.flags.disabledDuringWindow, 'none');
  } finally {
    await scenario.cleanup();
  }
});

test('coverage copy shows the enrolled local opening time, not a fixed 09:00', async () => {
  const scenario = await createSimulationScenario({ start: '2031-03-01T05:00:00.000Z' });
  try {
    await scenario.enroll('2031-03-01');
    const report = await scenario.report('2031-03-01T05:30:00.000Z', {
      from: '2031-03-01',
      to: '2031-03-02',
    });
    assert.ok(report.today.slots.length > 0);
    assert.ok(report.today.slots.every((slot) => slot.display.code === 'UPCOMING'));
    const html = renderCoveragePage(report);
    assert.ok(html.includes('Window opens at 09:00 MSK.'), 'per-slot opening time');
    assert.ok(!html.includes('Window opens 09:00 local'));
    assert.ok(html.includes('opens at the enrolled local opening time'));
  } finally {
    await scenario.cleanup();
  }
});
