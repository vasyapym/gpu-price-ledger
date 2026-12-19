import { dataModeLabel, dataModeNotice, type DataMode } from './read-context.js';
import type {
  OperationReport,
  Period,
  PeriodWithTarget,
  Slot,
  SourceNow,
  SourceTotals,
} from './operation-coverage.js';
import type { Reason } from './coverage-reasons.js';
import { escapeHtml } from './html.js';

function formatLocalParts(iso: string, timeZone: string): { date: string; time: string; dateTime: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return { date: 'unknown', time: 'unknown', dateTime: 'unknown' };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  const time = `${get('hour')}:${get('minute')}:${get('second')}`;
  return { date: day, time, dateTime: `${day} ${time}` };
}

function tzLabel(timeZone: string): string {
  return timeZone === 'Europe/Moscow' ? 'MSK' : timeZone;
}

function renderTime(iso: string, timeZone: string, label = ''): string {
  const parts = formatLocalParts(iso, timeZone);
  const suffix = label ? ` ${escapeHtml(label)}` : '';
  return `<time datetime="${escapeHtml(iso)}">${escapeHtml(parts.dateTime)}${suffix}</time>`;
}

function timeText(iso: string | null, timeZone: string, label = ''): string {
  if (!iso) return '—';
  const parts = formatLocalParts(iso, timeZone);
  return `${parts.dateTime}${label ? ` ${label}` : ''}`;
}

function reasonLabels(reasons: readonly Reason[], max = 8): string {
  if (!reasons || reasons.length === 0) return '';
  return reasons
    .slice(0, max)
    .map((reason) => `${escapeHtml(reason.label)} (${escapeHtml(reason.code)})`)
    .join('; ');
}

function slotIdentity(slot: Slot): string {
  return JSON.stringify([slot.enrollmentId, slot.scopeId, slot.localDate, slot.slotKey]);
}

function collectSlots(report: OperationReport): Slot[] {
  const map = new Map<string, Slot>();
  for (const slot of [...report.slots, ...report.today.slots]) {
    map.set(slotIdentity(slot), slot);
  }
  return [...map.values()];
}

function safeCode(value: string): string {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'UNKNOWN';
}

function safeData(value: string): string {
  return /^[a-zA-Z0-9._:-]{0,128}$/.test(value) ? value : 'unknown';
}

function safeNumericId(value: string): string {
  return /^[0-9]{1,20}$/.test(value) ? value : '0';
}

function compareNumericIds(left: string, right: string): number {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  } catch {
    return left < right ? -1 : left > right ? 1 : 0;
  }
}

function percentText(bps: number | null): string {
  return bps === null ? 'not measured' : `${(bps / 100).toFixed(2)}%`;
}

function sourceStatusLabel(source: SourceNow): string {
  switch (source.shoppingState) {
    case 'inactive':
      return 'Inactive';
    case 'disabled':
      return 'Disabled';
    case 'no_publication':
      return 'No accepted publication';
    case 'eligible':
      return 'Eligible';
    case 'verified_unavailable':
      return 'Verified — out of stock';
    case 'expired_prices':
      return 'No fresh eligible prices';
    case 'future_only':
      return 'Future-only observations';
    case 'no_qualifying_comparison':
      return 'No qualifying comparison';
  }
}

function todaySlotNarrative(slot: Slot, timeZone: string, label: string): string {
  const scopePrefix = `Scope ${escapeHtml(slot.scopeId)}: `;
  const reason = slot.latestReason ? ` — ${escapeHtml(slot.latestReason.label)}` : '';
  switch (slot.display.code) {
    case 'UPCOMING':
      return `${scopePrefix}Window opens at 09:00 ${escapeHtml(label)}.`;
    case 'DUE':
      return `${scopePrefix}Open — no attempt yet.`;
    case 'NO_RECORDED_ATTEMPT':
      return `${scopePrefix}No recorded attempt.`;
    case 'OVERDUE':
      return `${scopePrefix}Attempt still marked running after window close — reconciliation needed.${reason}`;
    case 'FAILED':
      return `${scopePrefix}Failed${reason}.`;
    case 'INTERRUPTED':
      return `${scopePrefix}Interrupted${reason}.`;
    case 'REVIEW_REQUIRED':
      return `${scopePrefix}Candidate awaits review; held prices are not shown.${reason}`;
    case 'REJECTED':
      return `${scopePrefix}Review rejected; not published.${reason}`;
    case 'QUARANTINED':
      return `${scopePrefix}Quarantined; not published.${reason}`;
    case 'PUBLISHED_ON_TIME':
      return `${scopePrefix}Published on time (${escapeHtml(formatLocalParts(slot.firstPublication?.publishedAt ?? slot.acceptedPublication?.publishedAt ?? slot.opensAt, timeZone).dateTime)} ${escapeHtml(label)}).`;
    case 'PUBLISHED_LATE':
      return `${scopePrefix}Accepted now; first published after the deadline.`;
    case 'HISTORY_ONLY':
      return `${scopePrefix}Previously published — not current.`;
    case 'ACCEPTED_UNPUBLISHED':
      return `${scopePrefix}Accepted — not published.`;
    default:
      return `${scopePrefix}${escapeHtml(slot.display.label)}${reason}.`;
  }
}

function sourceTodayText(source: SourceNow, todaySlots: readonly Slot[], timeZone: string, label: string, ledgerMode: OperationReport['ledgerMode']): string {
  const own = todaySlots.filter((slot) => slot.sourceKey === source.sourceKey);
  if (own.length === 0) {
    if (ledgerMode === 'fixture') return 'No live schedule for fixture data.';
    return 'No slot enrolled today.';
  }
  const lines = own.map((slot) => {
    const narrative = todaySlotNarrative(slot, timeZone, label);
    const stay =
      source.shoppingState === 'eligible' && (slot.display.code === 'FAILED' || slot.display.code === 'REVIEW_REQUIRED' || slot.display.code === 'QUARANTINED')
        ? 'Previous accepted prices remain eligible. '
        : '';
    return `<div class="today-line">Today: ${stay}${narrative}</div>`;
  });
  return lines.join('');
}

function renderSourceRow(
  source: SourceNow,
  report: OperationReport,
  timeZone: string,
  label: string,
): string {
  const expires = source.nextEligibleExpiryAt
    ? `Next eligible expiry: ${renderTime(source.nextEligibleExpiryAt, timeZone, label)}`
    : source.nextExpiryAt
      ? `Next fresh observation expiry: ${renderTime(source.nextExpiryAt, timeZone, label)}`
      : 'Next expiry: —';
  const stockParts: string[] = [];
  stockParts.push(`Eligible offers: ${source.eligibleOffers}`);
  stockParts.push(`eligible sellers: ${source.eligibleSellers}`);
  if (source.freshOutOfStock > 0 || source.freshPreorder > 0 || source.freshUnknownStock > 0) {
    stockParts.push(
      `fresh out of stock ${source.freshOutOfStock}, preorder ${source.freshPreorder}, unknown stock ${source.freshUnknownStock}`,
    );
  }
  if (source.freshLaneObservations > 0) {
    stockParts.push(
      `fresh qualifying-lane observations ${source.freshLaneObservations} (out of stock ${source.freshLaneOutOfStock})`,
    );
  }
  stockParts.push(`expired candidates ${source.expiredCandidates}`);
  const mixed =
    source.mixedAge && source.totalObservations > 0
      ? ` <span class="mixed">Mixed ages — ${source.freshObservations}/${source.totalObservations} fresh; some quotes excluded as expired.</span>`
      : '';
  const stop =
    source.originStopNow === true
      ? ` <span class="stop">Origin stopped${source.originStopReason ? ` — ${escapeHtml(source.originStopReason.label)}` : ''}.</span>`
      : '';
  const todayHtml = sourceTodayText(source, report.today.slots, timeZone, label, report.ledgerMode);
  return `<tr data-source-state="${escapeHtml(source.shoppingState)}">
    <th scope="row">${escapeHtml(source.storeName)} <span class="muted">(${escapeHtml(source.sourceKey)})</span>${source.active ? '' : '<br><span class="muted">Inactive source</span>'}</th>
    <td><span class="badge" data-state="${escapeHtml(source.shoppingState)}">${escapeHtml(sourceStatusLabel(source))}</span>${mixed}${stop}</td>
    <td>${source.freshObservations}/${source.totalObservations} fresh (${source.coverageState === 'all' ? 'all observed rows fresh' : source.coverageState === 'none' ? 'no selected observations' : source.freshObservations === 0 ? 'no fresh observations' : 'mixed observation ages'})<br>
      Last priced verification: ${source.lastPriceVerifiedAt ? renderTime(source.lastPriceVerifiedAt, timeZone, label) : '—'}<br>
      Oldest observation: ${source.oldestVerifiedAt ? renderTime(source.oldestVerifiedAt, timeZone, label) : '—'}; newest observation: ${source.newestVerifiedAt ? renderTime(source.newestVerifiedAt, timeZone, label) : '—'}<br>
      ${expires}<br>
      Earliest expiry: ${source.earliestFreshUntil ? renderTime(source.earliestFreshUntil, timeZone, label) : '—'}; latest expiry: ${source.latestFreshUntil ? renderTime(source.latestFreshUntil, timeZone, label) : '—'}<br>
      Snapshots: ${source.publishedScopeCount}/${source.activeScopeCount} active scope(s) published.</td>
    <td>${escapeHtml(stockParts.join('; '))}.</td>
    <td>${todayHtml}</td>
  </tr>`;
}

function renderTrustSection(report: OperationReport): string {
  const timeZone = report.market.tz;
  const label = tzLabel(timeZone);
  const coverage = report.shopping.coverage;
  const configured = coverage.configuredSources;
  const published = coverage.publishedSources;
  const fresh = coverage.freshSources;
  const sellers = coverage.eligibleSellers;
  return `<section>
    <h2>Can I trust today’s comparison?</h2>
    <p>Market: ${configured} enabled source${configured === 1 ? '' : 's'}, ${published} with an accepted snapshot. This comparison: ${fresh} source${fresh === 1 ? '' : 's'} with eligible offers, ${sellers} eligible seller${sellers === 1 ? '' : 's'}.</p>
    <p class="note">Market-wide denominators are configured versus published active enabled sources. Verified sources (any fresh observation): ${report.shopping.verifiedSources}; fully verified (every selected observation fresh): ${report.shopping.fullyVerifiedSources}. Eligible offers are new, regular terms, in stock, priced, carry a valid public link, and are verified within 36 hours of the evaluation instant.</p>
    <div class="table-scroll">
      <table class="sources">
        <caption>Current shopping sources and today’s state</caption>
        <thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Freshness</th><th scope="col">Stock &amp; eligibility</th><th scope="col">Today</th></tr></thead>
        <tbody>${report.shopping.sources.map((source) => renderSourceRow(source, report, timeZone, label)).join('')}</tbody>
      </table>
    </div>
  </section>`;
}

function renderAttentionSection(report: OperationReport): string {
  const allSlots = collectSlots(report);
  const overdue = allSlots.filter((slot) => slot.flags.overdue);
  const openDue = allSlots.filter((slot) => slot.window === 'open' && slot.attemptCount === 0);
  const incomplete = allSlots.filter(
    (slot) => slot.acquisition === 'incomplete' || slot.acquisition === 'failed',
  );
  const disabled = report.shopping.sources.filter((source) => source.shoppingState === 'disabled');
  const stopped = report.shopping.sources.filter((source) => source.originStopNow === true);
  const expired = report.shopping.sources.filter((source) => source.shoppingState === 'expired_prices');
  const regionUncommissioned = allSlots.some(
    (slot) =>
      slot.latestReason?.code === 'REGION_EVIDENCE_UNVERIFIED' ||
      slot.decisionReasons.some((reason) => reason.code === 'REGION_EVIDENCE_UNVERIFIED') ||
      slot.latestCandidate?.reasons.some((reason) => reason.code === 'REGION_EVIDENCE_UNVERIFIED') === true,
  ) || report.outstandingReviews.items.some((item) =>
    item.reasons.some((reason) => reason.code === 'REGION_EVIDENCE_UNVERIFIED'),
  );
  const hasRegard =
    report.ledgerMode === 'live' &&
    report.shopping.sources.some((source) => source.sourceKey === 'regard');
  const items: string[] = [];
  const reviews = report.outstandingReviews;
  if (reviews.total === 0) {
    items.push('<li><strong>Outstanding reviews:</strong> None.</li>');
  } else {
    const countLine = reviews.hasMore
      ? `Showing ${reviews.items.length} of ${reviews.total} unresolved reviews, oldest first.`
      : `${reviews.total} unresolved review${reviews.total === 1 ? '' : 's'}.`;
    items.push(
      `<li><strong>Outstanding reviews:</strong> ${escapeHtml(countLine)}<ul class="reviews">${reviews.items
        .map(
          (item) =>
            `<li>${escapeHtml(item.localDate)} · ${escapeHtml(item.sourceKey)} · scope ${escapeHtml(safeNumericId(item.scopeId))} · run ${escapeHtml(safeNumericId(item.runId))} · interpretation ${escapeHtml(safeNumericId(item.interpretationId))}${item.reasons.length > 0 ? ` · ${reasonLabels(item.reasons)}` : ''}</li>`,
        )
        .join('')}</ul></li>`,
    );
  }
  if (overdue.length > 0) {
    items.push(
      `<li><strong>Overdue running attempts:</strong> ${overdue
        .slice(0, 20)
        .map((slot) => `${escapeHtml(slot.localDate)} ${escapeHtml(slot.sourceKey)} scope ${escapeHtml(safeNumericId(slot.scopeId))} — reconciliation needed`)
        .join('; ')}</li>`,
    );
  }
  if (openDue.length > 0) {
    items.push(
      `<li><strong>Open due slots:</strong> ${openDue
        .slice(0, 20)
        .map((slot) => `${escapeHtml(slot.localDate)} ${escapeHtml(slot.sourceKey)} scope ${escapeHtml(safeNumericId(slot.scopeId))} — open, no attempt yet`)
        .join('; ')}</li>`,
    );
  }
  if (incomplete.length > 0) {
    items.push(
      `<li><strong>Incomplete or failed runs:</strong> ${incomplete
        .slice(0, 20)
        .map((slot) => `${escapeHtml(slot.localDate)} ${escapeHtml(slot.sourceKey)} scope ${escapeHtml(safeNumericId(slot.scopeId))} — ${escapeHtml(slot.acquisition)}`)
        .join('; ')}</li>`,
    );
  }
  if (disabled.length > 0) {
    items.push(
      `<li><strong>Disabled sources:</strong> ${disabled
        .map((source) => `${escapeHtml(source.storeName)} (${escapeHtml(source.sourceKey)})`)
        .join(', ')}.</li>`,
    );
  }
  if (stopped.length > 0) {
    items.push(
      `<li><strong>Stopped origins:</strong> ${stopped
        .map(
          (source) =>
            `${escapeHtml(source.storeName)} (${escapeHtml(source.sourceKey)})${source.originStopReason ? ` — ${escapeHtml(source.originStopReason.label)}` : ''}`,
        )
        .join(', ')}. Origin stop is acquisition safety and does not automatically withdraw already accepted quotes.</li>`,
    );
  }
  if (expired.length > 0) {
    items.push(
      `<li><strong>Expired sources:</strong> ${expired
        .map((source) => `${escapeHtml(source.storeName)} (${escapeHtml(source.sourceKey)})`)
        .join(', ')} — no fresh eligible prices.</li>`,
    );
  }
  if (regionUncommissioned || hasRegard) {
    items.push(
      '<li><strong>Commissioning limitation:</strong> Live region verification remains uncommissioned for Regard until a reviewed price-region rule exists.</li>',
    );
  }
  for (const notice of report.notices) {
    if (notice.code === 'DATA_MODE') continue;
    items.push(`<li><strong>Notice:</strong> ${escapeHtml(notice.label)}</li>`);
  }
  return `<section>
    <h2>What needs my attention?</h2>
    <ul class="attention">${items.join('')}</ul>
  </section>`;
}

function renderSourceTotalsRow(row: SourceTotals): string {
  return `<tr><th scope="row">${escapeHtml(row.sourceKey)}</th><td>${row.expectedClosedSlots}</td><td>${row.completeAcquisitions}</td><td>${row.onTimePublications} (${escapeHtml(percentText(row.publicationRateBps))})</td><td>${row.acceptedHistory}</td><td>${row.coveredDateCount}</td><td>${row.attemptedSlots}</td><td>${row.noRecordedAttemptSlots}</td></tr>`;
}

function targetStateLabel(state: PeriodWithTarget['targetState']): string {
  switch (state) {
    case 'not-measured':
      return 'Not measured — no enrolled closed slots in this window; operating target not assessed.';
    case 'partial':
      return 'Partial window; operating target not assessed.';
    case 'met':
      return 'Met the 95% target over the full enrolled 30-date window.';
    case 'below':
      return 'Below the 95% target over the full enrolled 30-date window.';
  }
}

function renderReliabilitySection(report: OperationReport, timeZone: string, label: string): string {
  const rolling = report.rolling30;
  const selected = report.selected;
  const marketLabel = timeZone === 'Europe/Moscow' ? 'Moscow' : escapeHtml(label);
  const B = rolling.onTimePublications;
  const N = rolling.expectedClosedSlots;
  const coveredRange =
    rolling.coveredDateCount === 0
      ? 'no enrolled dates'
      : rolling.firstCoveredDate === rolling.lastCoveredDate
        ? `${rolling.firstCoveredDate} (${rolling.coveredDateCount} date${rolling.coveredDateCount === 1 ? '' : 's'}, ${rolling.expectedClosedSlots} slot${rolling.expectedClosedSlots === 1 ? '' : 's'})`
        : `${rolling.firstCoveredDate}–${rolling.lastCoveredDate} (${rolling.coveredDateCount} date${rolling.coveredDateCount === 1 ? '' : 's'}, ${rolling.expectedClosedSlots} slot${rolling.expectedClosedSlots === 1 ? '' : 's'})`;
  return `<section>
    <h2>How reliably did we deliver?</h2>
    <p><strong>95% on-time publication over the last 30 closed ${marketLabel} dates.</strong></p>
    <p class="big">B ${B}/${N} (${escapeHtml(percentText(rolling.publicationRateBps))}) · A ${rolling.completeAcquisitions}/${N} · C ${rolling.acceptedHistory}/${N}</p>
    <p>Trailing 30 dates: ${escapeHtml(rolling.from)}–${escapeHtml(rolling.to)} (exclusive end); enrolled dates: ${escapeHtml(coveredRange)}. ${escapeHtml(targetStateLabel(rolling.targetState))}</p>
    <p class="note">A = complete acquisition in window; B = first publication on time; C = authoritative accepted history now. A late approval restores accepted history (C), not the original delivery (B). The denominator includes expected closed slots even with no attempts or suspension. A full window requires 30 enrolled dates and does not by itself prove every scope ran or that the commissioning study passed.</p>
    <h3>Selected range ${escapeHtml(selected.from)} to ${escapeHtml(selected.to)} (exclusive end)</h3>
    <p>Closed slots: ${selected.expectedClosedSlots}; A ${selected.completeAcquisitions}/${selected.expectedClosedSlots}; B ${selected.onTimePublications}/${selected.expectedClosedSlots} (${escapeHtml(percentText(selected.publicationRateBps))}); C ${selected.acceptedHistory}/${selected.expectedClosedSlots}; expected selected slots ${selected.expectedSlots}; attempted ${selected.attemptedSlots}; no recorded attempt ${selected.noRecordedAttemptSlots}; late first publications ${selected.lateFirstPublications}; corrected slots ${selected.correctedSlots}; unresolved reviews ${selected.unresolvedReviewSlots}.</p>
    <p>Dates with enrollment: ${selected.coveredDateCount === 0 ? 'none' : `${escapeHtml(selected.firstCoveredDate ?? '')}${selected.firstCoveredDate === selected.lastCoveredDate ? '' : `–${escapeHtml(selected.lastCoveredDate ?? '')}`} (${selected.coveredDateCount} date${selected.coveredDateCount === 1 ? '' : 's'})`}.</p>
    <div class="table-scroll">
      <table>
        <caption>Selected range breakdown by source</caption>
        <thead><tr><th scope="col">Source</th><th scope="col">Closed slots (N)</th><th scope="col">Complete (A)</th><th scope="col">On time (B)</th><th scope="col">Accepted now (C)</th><th scope="col">Enrolled dates</th><th scope="col">Attempted slots</th><th scope="col">No attempt</th></tr></thead>
        <tbody>${selected.bySource.map(renderSourceTotalsRow).join('')}</tbody>
      </table>
    </div>
  </section>`;
}

function renderSlotCell(slot: Slot, timeZone: string, label: string, queueReasons: Map<string, Reason[]>): string {
  const flags: string[] = [];
  if (slot.flags.overdue) flags.push('Overdue');
  if (slot.flags.corrected) flags.push('Corrected');
  if (slot.decision === 'accepted' && slot.flags.hasOutstandingReview) {
    flags.push('Correction awaiting review');
  }
  if (slot.flags.disabledDuringWindow !== 'none') {
    flags.push(`Disabled during window (${slot.flags.disabledDuringWindow})`);
  }
  if (slot.flags.originStopDuringWindow === true) flags.push('Origin stopped during window');
  if (slot.flags.interrupted) flags.push('Interrupted');
  if (slot.flags.replayed) flags.push('Replayed');
  if (slot.flags.approvedLater) flags.push('Approved after review');
  if (slot.flags.policyDisabledAtAttempt) flags.push('Policy disabled at attempt');
  if (slot.flags.hasOutstandingReview && slot.decision !== 'accepted') flags.push('Awaiting review');
  if (slot.acquisition === 'incomplete') flags.push('Incomplete acquisition');
  const flagText = flags.length > 0 ? ` <span class="flags">${escapeHtml(flags.join(' · '))}</span>` : '';
  const reasonText = slot.latestReason ? ` <span class="muted">${escapeHtml(slot.latestReason.label)}</span>` : '';
  const attemptsHtml = slot.attempts
    .slice(0, 20)
    .map((attempt) => {
      const attemptReason = attempt.reason ? `; ${escapeHtml(attempt.reason.label)}` : '';
      return `<li>Attempt ${attempt.attempt} (run ${escapeHtml(safeNumericId(attempt.runId))}): ${escapeHtml(attempt.status)}; started ${renderTime(attempt.startedAt, timeZone, label)}; completed ${attempt.acquisitionCompletedAt ? renderTime(attempt.acquisitionCompletedAt, timeZone, label) : '—'}; finished ${attempt.finishedAt ? renderTime(attempt.finishedAt, timeZone, label) : '—'}; counters reservations ${attempt.counters.reservations}, outcomes ${attempt.counters.outcomes}, captured ${attempt.counters.captured}, pending ${attempt.counters.pendingReservations}; retryable at failure ${attempt.retryableAtFailure ? 'yes' : 'no'}${attemptReason}</li>`;
    })
    .join('');
  const decisionReasonText = reasonLabels(slot.decisionReasons);
  const candidate = slot.latestCandidate;
  const candidateText = candidate
    ? `Latest candidate: interpretation ${escapeHtml(safeNumericId(candidate.interpretationId))}, state ${escapeHtml(candidate.state)}, disposition ${escapeHtml(candidate.disposition)}${candidate.decidedAt ? `, decided ${renderTime(candidate.decidedAt, timeZone, label)}` : ''}${candidate.reasons.length > 0 ? `, reasons ${reasonLabels(candidate.reasons)}` : ''}.`
    : 'Latest candidate: none.';
  const outstanding = slot.outstandingReviewIds
    .map((id) => {
      const reasons = queueReasons.get(id) ?? [];
      return `interpretation ${escapeHtml(safeNumericId(id))}${reasons.length > 0 ? ` (${reasonLabels(reasons)})` : ''}`;
    })
    .join('; ');
  const publicationText = `First publication: ${slot.firstPublication ? `${escapeHtml(safeNumericId(slot.firstPublication.publicationId))} at ${renderTime(slot.firstPublication.publishedAt, timeZone, label)}` : 'none'}; accepted publication: ${slot.acceptedPublication ? `${escapeHtml(safeNumericId(slot.acceptedPublication.publicationId))} at ${renderTime(slot.acceptedPublication.publishedAt, timeZone, label)}` : 'none'}; publication count ${slot.publicationCount}, superseded ${slot.supersededPublicationCount}.`;
  return `<div class="slot-cell" data-window="${escapeHtml(slot.window)}" data-acquisition="${escapeHtml(slot.acquisition)}" data-decision="${escapeHtml(slot.decision)}" data-publication="${escapeHtml(slot.publication)}" data-local-date="${escapeHtml(slot.localDate)}" data-scope-id="${escapeHtml(safeNumericId(slot.scopeId))}" data-display-code="${escapeHtml(safeCode(slot.display.code))}">
      <span class="scope-label">Scope ${escapeHtml(safeNumericId(slot.scopeId))}</span>
      <span class="state">${escapeHtml(slot.display.label)}</span>${reasonText}${flagText}
      <details>
        <summary>Slot details</summary>
        <p>Local date ${escapeHtml(slot.localDate)} · timezone ${escapeHtml(slot.timezone)} · window ${escapeHtml(slot.window)} · acquisition ${escapeHtml(slot.acquisition)} · decision ${escapeHtml(slot.decision)} · publication ${escapeHtml(slot.publication)}</p>
        <p>Measures: A complete in window ${slot.measures.completeInWindow ? 'yes' : 'no'} · B first publication on time ${slot.measures.firstPublishedInWindow ? 'yes' : 'no'} · C accepted history now ${slot.measures.acceptedNow ? 'yes' : 'no'}</p>
        <p>UTC boundaries: slot key ${renderTime(slot.slotKey, timeZone, label)} (<code>${escapeHtml(slot.slotKey)}</code>); opens ${renderTime(slot.opensAt, timeZone, label)} (<code>${escapeHtml(slot.opensAt)}</code>); closes ${renderTime(slot.closesAt, timeZone, label)} (<code>${escapeHtml(slot.closesAt)}</code>).</p>
        <p>Acquisition: run ${escapeHtml(slot.acquisitionRunId ? safeNumericId(slot.acquisitionRunId) : '—')}; started ${slot.acquisitionStartedAt ? renderTime(slot.acquisitionStartedAt, timeZone, label) : '—'}; completed ${slot.acquisitionCompletedAt ? renderTime(slot.acquisitionCompletedAt, timeZone, label) : '—'}; latest run ${escapeHtml(slot.latestRunId ? safeNumericId(slot.latestRunId) : '—')}; latest reason ${escapeHtml(slot.latestReason ? `${slot.latestReason.label} (${slot.latestReason.code})` : '—')}.</p>
        <p>Interpretations: original ${escapeHtml(slot.originalInterpretationId ? safeNumericId(slot.originalInterpretationId) : '—')}${slot.originalInterpretationState ? ` (${escapeHtml(slot.originalInterpretationState)})` : ''}; effective ${escapeHtml(slot.effectiveInterpretationId ? safeNumericId(slot.effectiveInterpretationId) : '—')}. ${candidateText}</p>
        <p>${publicationText}</p>
        <p>Versions: boundary v${escapeHtml(String(slot.versions.boundaryVersion))} · digest ${escapeHtml(slot.versions.boundaryDigest)} · adapter ${escapeHtml(slot.versions.adapterBuild)} · rules ${escapeHtml(slot.versions.rulesVersion)} · catalog ${escapeHtml(slot.versions.catalogVersion)} · expected requests ${escapeHtml(String(slot.versions.expectedRequests))}.</p>
        <p>Attempts (${slot.attemptCount}): ${attemptsHtml ? `<ul>${attemptsHtml}</ul>` : 'none'}${slot.attemptCount > 20 ? 'Showing first 20 attempts.' : ''}</p>
        <p>Reasons: ${decisionReasonText || '—'}${outstanding ? ` · Outstanding reviews: ${outstanding}` : ''}</p>
        <p>Flags: enabled now ${slot.flags.enabledNow ? 'yes' : 'no'}; disabled during window ${escapeHtml(slot.flags.disabledDuringWindow)}; policy history inconsistent ${slot.flags.policyHistoryInconsistent ? 'yes' : 'no'}; origin stopped now ${slot.flags.originStopNow === null ? 'unknown' : slot.flags.originStopNow ? 'yes' : 'no'}; origin stopped during window ${slot.flags.originStopDuringWindow === null ? 'unknown' : slot.flags.originStopDuringWindow ? 'yes' : 'no'}; interrupted ${slot.flags.interrupted ? 'yes' : 'no'}; overdue ${slot.flags.overdue ? 'yes' : 'no'}; corrected ${slot.flags.corrected ? 'yes' : 'no'}; approved later ${slot.flags.approvedLater ? 'yes' : 'no'}; replayed ${slot.flags.replayed ? 'yes' : 'no'}; policy disabled at attempt ${slot.flags.policyDisabledAtAttempt ? 'yes' : 'no'}; historical delivery ${slot.flags.hasHistoricalDelivery ? 'yes' : 'no'}; outstanding review ${slot.flags.hasOutstandingReview ? 'yes' : 'no'}.</p>
      </details>
    </div>`;
}

function addIsoDays(value: string, days: number): string {
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function enumerateDates(range: { from: string; to: string }): string[] {
  const dates: string[] = [];
  let current = range.from;
  let guard = 0;
  while (current < range.to && guard < 400) {
    dates.push(current);
    const next = addIsoDays(current, 1);
    if (next <= current) break;
    current = next;
    guard += 1;
  }
  return dates;
}

function coverageHref(marketKey: string, from?: string, to?: string): string {
  const params = new URLSearchParams();
  params.set('market', marketKey);
  if (from !== undefined) params.set('from', from);
  if (to !== undefined) params.set('to', to);
  return `/coverage?${params.toString()}`;
}

function renderNavigation(report: OperationReport): string {
  const marketKey = report.market.key;
  const today = report.localToday;
  const last7 = coverageHref(marketKey, addIsoDays(today, -7), today);
  const last30 = coverageHref(marketKey, addIsoDays(today, -30), today);
  const action = escapeHtml('/coverage');
  const marketAttr = escapeHtml(report.market.key);
  return `<nav class="range-nav" aria-label="Coverage ranges">
      <p><a href="${escapeHtml(last7)}">Last 7 completed dates</a> · <a href="${escapeHtml(last30)}">Last 30 completed dates</a></p>
      <form method="get" action="${action}">
        <input type="hidden" name="market" value="${marketAttr}">
        <label for="from">From (inclusive, YYYY-MM-DD)</label>
        <input id="from" name="from" value="${escapeHtml(report.range.from)}">
        <label for="to">To (exclusive end, YYYY-MM-DD)</label>
        <input id="to" name="to" value="${escapeHtml(report.range.to)}">
        <button type="submit">Show range</button>
      </form>
      <p class="note">Requested ranges cover at most 30 local dates with an exclusive end. Today is shown separately and excluded from closed-slot totals.</p>
    </nav>`;
}

function renderTodaySection(report: OperationReport, timeZone: string, label: string, queueReasons: Map<string, Reason[]>): string {
  if (report.ledgerMode === 'fixture') return '';
  const todaySlots = report.today.slots;
  const content =
    todaySlots.length === 0
      ? '<p class="empty">No slot enrolled today.</p>'
      : `<div class="table-scroll"><table class="today-table">
          <caption>Today — ${escapeHtml(report.today.localDate)} (not yet measured in closed totals)</caption>
          <thead><tr><th scope="col">Source</th><th scope="col">Scope</th><th scope="col">State</th></tr></thead>
          <tbody>${todaySlots
            .map(
              (slot) =>
                `<tr><th scope="row">${escapeHtml(slot.sourceKey)}</th><td>${escapeHtml(safeNumericId(slot.scopeId))}</td><td>${renderSlotCell(slot, timeZone, label, queueReasons)}</td></tr>`,
            )
            .join('')}</tbody>
        </table></div>`;
  return `<section>
    <h2>Today — ${escapeHtml(report.today.localDate)} (separate from the closed grid)</h2>
    ${content}
  </section>`;
}

function renderGridSection(report: OperationReport, timeZone: string, label: string, queueReasons: Map<string, Reason[]>): string {
  const nav = renderNavigation(report);
  if (report.scheduleMode === 'not-enrolled') {
    return `<section>
      <h2>Date-by-source grid</h2>
      ${nav}
      <p class="empty">No enrolled schedule for these dates.</p>
    </section>`;
  }
  const allSlots = collectSlots(report);
  const lookup = new Map<string, Slot[]>();
  for (const slot of allSlots) {
    const key = `${slot.localDate}|${slot.sourceKey}`;
    const list = lookup.get(key) ?? [];
    list.push(slot);
    lookup.set(key, list);
  }
  const dates = enumerateDates(report.range);
  const sourceKeys = [...new Set(report.shopping.sources.map((source) => source.sourceKey))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const sourceByKey = new Map(report.shopping.sources.map((source) => [source.sourceKey, source]));
  const header = sourceKeys
    .map((key) => {
      const source = sourceByKey.get(key);
      return `<th scope="col">${escapeHtml(source?.storeName ?? key)}<br><span class="muted">${escapeHtml(key)}</span></th>`;
    })
    .join('');
  const rows = dates
    .map((date) => {
      const isToday = date === report.localToday;
      const rowLabel = isToday
        ? `Today — open/upcoming; not yet measured (${date})`
        : date;
      const cells = sourceKeys
        .map((key) => {
          const slots = (lookup.get(`${date}|${key}`) ?? [])
            .slice()
            .sort((a, b) => compareNumericIds(a.scopeId, b.scopeId));
          if (slots.length === 0) return '<td class="not-enrolled">Not enrolled</td>';
          return `<td>${slots.map((slot) => renderSlotCell(slot, timeZone, label, queueReasons)).join('')}</td>`;
        })
        .join('');
      return `<tr${isToday ? ' class="today-row"' : ''}><th scope="row">${escapeHtml(rowLabel)}</th>${cells}</tr>`;
    })
    .join('');
  return `<section>
    <h2>Date-by-source grid</h2>
    ${nav}
    <div class="table-scroll">
      <table class="grid">
        <caption>Daily expected slots by local civil date and source. Window opens 09:00 local and closes next local midnight (exclusive). Only closed dates count in selected totals; today is not yet measured.</caption>
        <thead><tr><th scope="col">Local date</th>${header || '<th scope="col">No sources</th>'}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
}

function renderLegend(report: OperationReport): string {
  const allSlots = collectSlots(report);
  const displayStates = new Map<string, string>();
  for (const slot of allSlots) {
    displayStates.set(slot.display.code, slot.display.label);
  }
  const baseLegend = [
    '<li><strong>Not enrolled</strong> — no expected slot enrolled for this source and date.</li>',
    '<li><strong>No recorded attempt</strong> — enrolled closed slot with no recorded attempt.</li>',
    '<li><strong>Open — no attempt yet</strong> — enrolled open slot with no attempt so far.</li>',
    '<li><strong>Upcoming</strong> — enrolled slot whose window has not opened.</li>',
  ];
  const states = [...displayStates.entries()]
    .filter(([code]) => !['NO_RECORDED_ATTEMPT', 'DUE', 'UPCOMING'].includes(code))
    .map(
      ([code, label]) =>
        `<li><code>${escapeHtml(safeCode(code))}</code> — ${escapeHtml(label)}</li>`,
    );
  const reasonMap = new Map<string, string>();
  for (const slot of allSlots) {
    if (slot.latestReason) reasonMap.set(slot.latestReason.code, slot.latestReason.label);
    for (const reason of slot.decisionReasons) reasonMap.set(reason.code, reason.label);
    for (const reason of slot.latestCandidate?.reasons ?? []) reasonMap.set(reason.code, reason.label);
  }
  for (const item of report.outstandingReviews.items) {
    for (const reason of item.reasons) reasonMap.set(reason.code, reason.label);
  }
  const reasons = [...reasonMap.entries()]
    .slice(0, 30)
    .map(([code, label]) => `<li><code>${escapeHtml(safeCode(code))}</code> — ${escapeHtml(label)}</li>`);
  return `<section class="legend">
    <h2>Legend</h2>
    <ul>${baseLegend.join('')}${states.join('')}</ul>
    <p>Deadline: opens 09:00 local, closes next local midnight (exclusive); a delivery exactly at close is late.</p>
    <p>Stock differences: fresh observations may be out of stock, preorder or stock-unknown and still count as verified freshness, but only new condition, regular terms, in-stock priced offers with a valid public link are shopping-eligible.</p>
    ${reasons.length > 0 ? `<p>Reason codes shown in this report:</p><ul class="reasons">${reasons.join('')}</ul>` : ''}
  </section>`;
}

function renderNotices(report: OperationReport): string {
  const filtered = report.notices.filter((notice) => notice.code !== 'DATA_MODE');
  const modeNotice = dataModeNotice(report.dataMode);
  const labels = new Set<string>();
  if (modeNotice && report.ledgerMode !== 'simulation') labels.add(modeNotice);
  for (const notice of filtered) labels.add(notice.label);
  if (report.ledgerMode === 'fixture') {
    labels.add(
      report.dataMode === 'saved-source-example'
        ? 'Saved-source example — no live schedule'
        : report.dataMode === 'synthetic-example'
          ? 'Synthetic example — no live schedule'
          : 'Fixture ledger — no live schedule',
    );
  }
  if (report.ledgerMode === 'simulation') {
    labels.add('Simulation — test calendar, not live observations');
  }
  return [...labels].map((label) => `<p class="warning">${escapeHtml(label)}</p>`).join('');
}

function profileBadge(report: OperationReport): { badge: string; attrs: string; modeClass: string } {
  if (report.ledgerMode === 'simulation') {
    return {
      badge: 'Simulation — test calendar, not live observations',
      attrs: `data-ledger-mode="simulation" data-data-mode="simulation"`,
      modeClass: 'mode-simulation',
    };
  }
  if (report.ledgerMode === 'fixture') {
    return {
      badge: dataModeLabel(report.dataMode),
      attrs: `data-ledger-mode="fixture" data-data-mode="${escapeHtml(report.dataMode)}"`,
      modeClass: report.dataMode === 'saved-source-example' ? 'mode-saved' : 'mode-synthetic',
    };
  }
  return {
    badge: dataModeLabel(report.dataMode),
    attrs: `data-ledger-mode="live" data-data-mode="${escapeHtml(report.dataMode)}"`,
    modeClass: 'mode-live',
  };
}

export function renderCoveragePage(report: OperationReport): string {
  const timeZone = report.market.tz;
  const label = tzLabel(timeZone);
  const local = formatLocalParts(report.asOf, timeZone);
  const badge = profileBadge(report);
  const queueReasons = new Map<string, Reason[]>();
  for (const item of report.outstandingReviews.items) {
    queueReasons.set(item.interpretationId, item.reasons);
  }
  const compareHref = `/?market=${encodeURIComponent(report.market.key)}`;
  const region = report.market.region ? `, ${report.market.region}` : '';
  const header = `<header>
    <h1>GPU Price Ledger — Coverage</h1>
    <p class="meta">${escapeHtml(report.market.displayName)} (${escapeHtml(report.market.key)}) · ${escapeHtml(report.market.country)}${escapeHtml(region)} · timezone ${escapeHtml(report.market.tz)} (${escapeHtml(label)})</p>
    <p>Data mode/profile: <span class="data-mode ${badge.modeClass}" ${badge.attrs}>${escapeHtml(badge.badge)}</span></p>
    <p>Local evaluation: ${renderTime(report.asOf, timeZone, label)} · local date ${escapeHtml(local.date)} · UTC <code>${escapeHtml(report.asOf)}</code></p>
    <p class="note">This is an evaluation at the shown instant, not continuous monitoring. <a href="${escapeHtml(compareHref)}">Open the comparison for this market</a>.</p>
  </header>`;
  const notices = renderNotices(report);
  const trust = renderTrustSection(report);
  const attention = renderAttentionSection(report);
  if (report.ledgerMode === 'fixture') {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPU Price Ledger — Coverage — ${escapeHtml(report.market.displayName)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1180px; margin: 2rem auto; padding: 0 1rem; color: #1c1c1e; line-height: 1.45; }
    h1 { margin-bottom: .25rem; } h2 { margin-top: 2rem; }
    .muted { color: #666; font-size: .9em; }
    .warning { background: #fff4e5; border: 1px solid #f0b35b; padding: .75rem 1rem; border-radius: 6px; }
    .note { color: #555; font-size: .92em; }
    .data-mode { display: inline-block; padding: .1rem .45rem; border-radius: 4px; border: 1px solid currentColor; font-weight: 600; }
    .data-mode.mode-synthetic { color: #8a4b00; background: #fff4e5; }
    .data-mode.mode-saved { color: #1f4f8a; background: #eaf2ff; }
    .data-mode.mode-live { color: #1f6b36; background: #e9f7ee; }
    .data-mode.mode-simulation { color: #7a1f1f; background: #fff0f0; }
    .table-scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; margin: 1rem 0; }
    caption { text-align: left; font-weight: 600; margin-bottom: .35rem; }
    th, td { text-align: left; padding: .55rem .5rem; border-bottom: 1px solid #e2e2e7; vertical-align: top; }
    th { background: #fafafa; font-size: .85rem; letter-spacing: .02em; }
    .badge { display: inline-block; padding: .1rem .4rem; border: 1px solid currentColor; border-radius: 4px; font-weight: 600; }
    .panel { background: #f5f5f7; border-radius: 6px; padding: 1rem; margin: 1rem 0; }
    footer { margin-top: 2rem; color: #666; font-size: .85rem; }
  </style>
</head>
<body>
  ${header}
  ${notices}
  ${trust}
  ${attention}
  <section>
    <h2>Operational schedule</h2>
    <div class="panel">
      <p><strong>No live operational schedule.</strong> This fixture ledger has no expected daily schedule, no rolling reliability target and no historical coverage grid. The timestamps above are frozen saved-source observations, not live market coverage.</p>
    </div>
  </section>
  <footer>University/operator local read view. JavaScript is not required.</footer>
</body>
</html>`;
  }
  const reliability = renderReliabilitySection(report, timeZone, label);
  const today = renderTodaySection(report, timeZone, label, queueReasons);
  const grid = renderGridSection(report, timeZone, label, queueReasons);
  const legend = renderLegend(report);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPU Price Ledger — Coverage — ${escapeHtml(report.market.displayName)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1180px; margin: 2rem auto; padding: 0 1rem; color: #1c1c1e; line-height: 1.45; }
    h1 { margin-bottom: .25rem; } h2 { margin-top: 2rem; } h3 { margin-top: 1.5rem; }
    .muted { color: #666; font-size: .9em; }
    .warning { background: #fff4e5; border: 1px solid #f0b35b; padding: .75rem 1rem; border-radius: 6px; }
    .note { color: #555; font-size: .92em; }
    .data-mode { display: inline-block; padding: .1rem .45rem; border-radius: 4px; border: 1px solid currentColor; font-weight: 600; }
    .data-mode.mode-synthetic { color: #8a4b00; background: #fff4e5; }
    .data-mode.mode-saved { color: #1f4f8a; background: #eaf2ff; }
    .data-mode.mode-live { color: #1f6b36; background: #e9f7ee; }
    .data-mode.mode-simulation { color: #7a1f1f; background: #fff0f0; }
    .data-mode[data-ledger-mode="simulation"] { color: #7a1f1f; background: #fff0f0; }
    .table-scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; margin: 1rem 0; }
    caption { text-align: left; font-weight: 600; margin-bottom: .35rem; }
    th, td { text-align: left; padding: .55rem .5rem; border-bottom: 1px solid #e2e2e7; vertical-align: top; }
    th { background: #fafafa; font-size: .85rem; letter-spacing: .02em; }
    .badge { display: inline-block; padding: .1rem .4rem; border: 1px solid currentColor; border-radius: 4px; font-weight: 600; }
    .big { font-size: 1.25rem; font-weight: 700; }
    .slot-cell { border-left: 3px solid #b9b9c3; padding-left: .45rem; margin-bottom: .45rem; }
    .scope-label { display: block; font-size: .78rem; color: #555; }
    .state { font-weight: 600; }
    .flags { color: #6a3b00; }
    .not-enrolled { color: #777; font-style: italic; }
    .today-line { margin-bottom: .3rem; }
    .range-nav form { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; margin: .75rem 0; }
    .range-nav label { display: block; font-size: .85rem; }
    details { margin-top: .35rem; }
    summary { cursor: pointer; color: #1f4f8a; }
    .attention li { margin-bottom: .3rem; }
    .empty { background: #f5f5f7; padding: .75rem 1rem; border-radius: 6px; }
    footer { margin-top: 2rem; color: #666; font-size: .85rem; }
    @media (max-width: 700px) { body { margin: 1rem auto; } th, td { padding: .45rem .35rem; } }
  </style>
</head>
<body>
  ${header}
  ${notices}
  ${trust}
  ${attention}
  ${reliability}
  ${today}
  ${grid}
  ${legend}
  <footer>Local operator read view; evaluation instant frozen for this response. JavaScript is not required. No automatic refresh or write actions are present.</footer>
</body>
</html>`;
}

function cleanTerminal(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function briefToday(slot: Slot): string {
  const reason = slot.latestReason ? ` ${slot.latestReason.code}` : '';
  switch (slot.display.code) {
    case 'UPCOMING':
      return 'upcoming';
    case 'DUE':
      return 'open — no attempt yet';
    case 'NO_RECORDED_ATTEMPT':
      return 'no recorded attempt';
    case 'OVERDUE':
      return 'overdue — reconcile';
    case 'FAILED':
      return `failed${reason}`;
    case 'INTERRUPTED':
      return `interrupted${reason}`;
    case 'REVIEW_REQUIRED':
      return 'awaiting review';
    case 'REJECTED':
      return 'review rejected';
    case 'QUARANTINED':
      return 'quarantined';
    case 'PUBLISHED_ON_TIME':
      return 'published on time';
    case 'PUBLISHED_LATE':
      return 'published late';
    case 'HISTORY_ONLY':
      return 'history only — not current';
    case 'ACCEPTED_UNPUBLISHED':
      return 'accepted — not published';
    default:
      return slot.display.label.toLowerCase();
  }
}

function briefSourceState(source: SourceNow): string {
  switch (source.shoppingState) {
    case 'inactive':
      return 'inactive';
    case 'disabled':
      return 'disabled';
    case 'no_publication':
      return 'no accepted publication';
    case 'eligible':
      return 'eligible';
    case 'verified_unavailable':
      return 'verified — out of stock';
    case 'expired_prices':
      return 'expired';
    case 'future_only':
      return 'future only';
    case 'no_qualifying_comparison':
      return 'no qualifying comparison';
  }
}

export function renderOperationBrief(report: OperationReport): string {
  const timeZone = report.market.tz;
  const label = tzLabel(timeZone);
  const local = formatLocalParts(report.asOf, timeZone);
  const ledgerLine =
    report.ledgerMode === 'live'
      ? 'live ledger'
      : report.ledgerMode === 'simulation'
        ? 'simulation ledger — test calendar, not live observations'
        : 'fixture ledger — no live schedule';
  const lines: string[] = [];
  lines.push(
    cleanTerminal(
      `${report.market.displayName} ${report.localToday} ${local.time} ${label} | evaluated ${report.asOf} | ${ledgerLine}`,
    ),
  );
  const c = report.shopping.coverage;
  lines.push(
    `Shopping ${c.configuredSources} configured / ${c.publishedSources} published / ${report.shopping.verifiedSources} verified / ${c.freshSources} eligible source${c.freshSources === 1 ? '' : 's'} | ${c.eligibleSellers} eligible seller${c.eligibleSellers === 1 ? '' : 's'}`,
  );
  lines.push(
    'Counters: A complete acquisition in window; B first publication on time; C authoritative accepted history now.',
  );
  if (report.ledgerMode === 'fixture') {
    lines.push('No live schedule: fixture ledger; rolling target not measured.');
  } else {
    if (report.scheduleMode === 'not-enrolled') {
      lines.push('No enrolled schedule for these dates.');
    }
    const s = report.selected;
    lines.push(
      `${s.from}..<${s.to}: ${s.expectedClosedSlots} closed | A ${s.completeAcquisitions}/${s.expectedClosedSlots} | B ${s.onTimePublications}/${s.expectedClosedSlots} (${percentText(s.publicationRateBps)}) | C ${s.acceptedHistory}/${s.expectedClosedSlots} | ${s.noRecordedAttemptSlots} no attempts`,
    );
    const r = report.rolling30;
    const targetStateText =
      r.targetState === 'not-measured' ? 'not measured' : r.targetState;
    lines.push(
      `Rolling 30: ${r.coveredDateCount} enrolled dates | B ${r.onTimePublications}/${r.expectedClosedSlots} (${percentText(r.publicationRateBps)}) | target 95% | ${targetStateText}`,
    );
  }
  const todaySlots = report.today.slots;
  for (const source of report.shopping.sources.slice(0, 20)) {
    const own = todaySlots.filter((slot) => slot.sourceKey === source.sourceKey);
    const todayText =
      own.length === 0
        ? report.ledgerMode === 'fixture'
          ? 'no live schedule'
          : 'no slot enrolled today'
        : own
            .map((slot) => `scope ${slot.scopeId} ${briefToday(slot)}`)
            .join('; ');
    const next = source.nextEligibleExpiryAt
      ? `${formatLocalParts(source.nextEligibleExpiryAt, timeZone).dateTime} ${label}`
      : '—';
    lines.push(
      cleanTerminal(
        `${source.sourceKey}: ${source.freshObservations}/${source.totalObservations} fresh; ${briefSourceState(source)}; next eligible expiry ${next} | today ${todayText}`,
      ),
    );
  }
  if (report.shopping.sources.length > 20) {
    lines.push(`… ${report.shopping.sources.length - 20} more source(s) omitted.`);
  }
  const allSlots = collectSlots(report);
  const overdue = allSlots.filter((slot) => slot.flags.overdue).length;
  const stopped = report.shopping.sources.filter((source) => source.originStopNow === true).length;
  const disabled = report.shopping.sources.filter((source) => source.shoppingState === 'disabled').length;
  lines.push(
    `Attention: ${report.outstandingReviews.total} outstanding reviews; ${overdue} overdue; ${stopped} stopped; ${disabled} disabled`,
  );
  return lines.join('\n');
}

