import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Db } from '../../src/db.ts';
import { closeDb, createDb } from '../../src/db.ts';
import { migrateToLatest } from '../../src/db/migrate.ts';
import { createSessionClock, type DailyContext } from '../../src/domain/daily-clock.ts';
import {
  collectDailyCurrentDay,
  type AttemptResult,
  type CollectionResult,
} from '../../src/domain/daily-collect.ts';
import { enrollSources, provisionReviewedLedger } from '../../src/domain/daily-ledger.ts';
import { inspectInterpretation, reviewInterpretation, type InspectionResult, type ReviewResult } from '../../src/domain/daily-review.ts';
import { readVerifiedEvidence } from '../../src/domain/evidence.ts';
import {
  getOperationCoverage,
  simulationReadProfile,
  type DateRange,
  type OperationReport,
  type Slot,
} from '../../src/domain/operation-coverage.ts';
import { getOffers } from '../../src/domain/query.ts';
import { createReadContext } from '../../src/domain/read-context.ts';
import { getLedgerIdentity } from '../../src/domain/profile-guard.ts';
import { canonicalJson } from '../../src/domain/canonical-json.ts';
import type { MarketConfig } from '../../src/domain/market-config.ts';
import { loadTestMarketConfig } from './market-config.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../../src/domain/daily-simulation.ts';
import type { Adapter, Capture, Page } from '../../src/domain/adapter.ts';
import type { WireResult } from '../../src/domain/daily-acquisition.ts';
import { runWithWriterSession, type WriterSession } from '../../src/domain/writer-session.ts';
import { createFixtureDatabase, type DatabaseTarget } from '../../scripts/lib/embedded-db.ts';
import {
  assertIdentitySequenceSafety,
  listPublicViews,
  loadMarketConfigSnapshot,
  readIdentitySequenceState,
  readPublicTableCounts,
  readSchemaMigrations,
  type IdentitySequenceRow,
  type MarketConfigSnapshot,
} from '../../scripts/lib/logical-backup.ts';
import { RegardAdapter } from '../../src/sources/regard/adapter.ts';
import { CitilinkAdapter } from '../../src/sources/citilink/adapter.ts';
import { fixturePageBytes, makeFixtureAcquisition, type AcquisitionHandler } from './scenario.ts';

export const RECOVERY_DATES = {
  d0: '2031-03-02',
  d1: '2031-03-03',
  d2: '2031-03-04',
  d3: '2031-03-05',
  d4: '2031-03-06',
  d5: '2031-03-07',
} as const;

export const RECOVERY_EVALUATED_AT = '2031-03-06T05:30:00.000Z';
export const RECOVERY_D4_OPEN_AT = '2031-03-06T06:10:00.000Z';
export const RECOVERY_INTERVAL = { from: RECOVERY_DATES.d0, to: RECOVERY_DATES.d4 } as const;

export function calendarSummary(report: OperationReport): {
  N: number;
  A: number;
  B: number;
  C: number;
  gaps: number;
  failedOrQuarantined: number;
} {
  return {
    N: report.selected.expectedClosedSlots,
    A: report.selected.completeAcquisitions,
    B: report.selected.onTimePublications,
    C: report.selected.acceptedHistory,
    gaps: report.selected.noRecordedAttemptSlots,
    failedOrQuarantined: report.selected.quarantinedSlots,
  };
}

export interface AppendCounts {
  runs: string;
  captures: string;
  interpretations: string;
  observations: string;
  publications: string;
  reservations: string;
  outcomes: string;
  blobs: string;
}

export function sameAppendCounts(left: AppendCounts, right: AppendCounts): boolean {
  return (
    left.runs === right.runs &&
    left.captures === right.captures &&
    left.interpretations === right.interpretations &&
    left.observations === right.observations &&
    left.publications === right.publications &&
    left.reservations === right.reservations &&
    left.outcomes === right.outcomes &&
    left.blobs === right.blobs
  );
}

export function matchesExpectedSourceSet(
  results: readonly { sourceKey: string }[],
  expectedSources: readonly string[],
): boolean {
  const keys = results.map((row) => row.sourceKey).sort();
  const expected = [...expectedSources].sort();
  return (
    results.length === expected.length &&
    keys.length === expected.length &&
    keys.every((key, index) => key === expected[index])
  );
}

export function slotAccountingProjection(slot: Slot): Record<string, unknown> {
  return {
    enrollmentId: slot.enrollmentId,
    scopeId: slot.scopeId,
    sourceKey: slot.sourceKey,
    policyId: slot.policyId,
    localDate: slot.localDate,
    timezone: slot.timezone,
    slotKey: slot.slotKey,
    opensAt: slot.opensAt,
    closesAt: slot.closesAt,
    versions: slot.versions,
    window: slot.window,
    acquisition: slot.acquisition,
    decision: slot.decision,
    publication: slot.publication,
    display: slot.display,
    attemptCount: slot.attemptCount,
    latestRunId: slot.latestRunId,
    attempts: slot.attempts,
    counters: slot.counters,
    acquisitionRunId: slot.acquisitionRunId,
    acquisitionStartedAt: slot.acquisitionStartedAt,
    acquisitionCompletedAt: slot.acquisitionCompletedAt,
    originalInterpretationId: slot.originalInterpretationId,
    originalInterpretationState: slot.originalInterpretationState,
    firstPublication: slot.firstPublication,
    flags: {
      enabledNow: slot.flags.enabledNow,
      disabledDuringWindow: slot.flags.disabledDuringWindow,
      policyHistoryInconsistent: slot.flags.policyHistoryInconsistent,
      originStopNow: slot.flags.originStopNow,
      originStopDuringWindow: slot.flags.originStopDuringWindow,
      interrupted: slot.flags.interrupted,
      overdue: slot.flags.overdue,
      approvedLater: slot.flags.approvedLater,
      policyDisabledAtAttempt: slot.flags.policyDisabledAtAttempt,
      hasOutstandingReview: slot.flags.hasOutstandingReview,
      hasHistoricalDelivery: slot.flags.hasHistoricalDelivery,
    },
    measures: slot.measures,
  };
}

export function historicalClosedSlotAccounting(report: OperationReport): Record<string, unknown> {
  const entries = report.slots
    .filter((slot) => slot.window === 'closed')
    .map(
      (slot) =>
        [`${slot.sourceKey}|${slot.localDate}`, slotAccountingProjection(slot)] as const,
    )
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries);
}

export interface SimulationServices {
  targetUrl: string;
  db: Db;
  evidenceDir: string;
  config: MarketConfig;
  clock: SimulationClock;
  ctx: DailyContext;
  runSim<T>(
    fn: (session: WriterSession) => Promise<T>,
    options?: { expectedProfile?: 'simulation' },
  ): Promise<T>;
  setClock(instant: string | Date): void;
  collect(handler?: AcquisitionHandler): Promise<CollectionResult>;
  inspect(interpretationId: string): Promise<InspectionResult>;
  approve(interpretationId: string, expectedPublicationId?: string): Promise<ReviewResult>;
  reject(interpretationId: string): Promise<ReviewResult>;
  replay(
    interpretationId: string,
    expectedPublicationId?: string,
    options?: { reviewAdapters?: Partial<Record<'regard' | 'citilink', Adapter>> },
  ): Promise<ReviewResult>;
  report(asOf: Date | string, requestedRange?: DateRange, marketKey?: string): Promise<OperationReport>;
}

/**
 * Compose simulation services around an existing populated ledger/evidence root.
 * Never migrates, provisions, seeds, creates evidence binding or enrolls automatically.
 */
export function createSimulationServices(input: {
  targetUrl: string;
  db: Db;
  evidenceDir: string;
  config: MarketConfig;
  clock: SimulationClock;
  simulationAdapters?: Partial<Record<'regard' | 'citilink', Adapter>>;
}): SimulationServices {
  const adapters = input.simulationAdapters ?? {
    regard: new RegardAdapter(),
    citilink: new CitilinkAdapter(),
  };
  const makeCtx = (overrides: { reviewAdapters?: Partial<Record<'regard' | 'citilink', Adapter>> } = {}): DailyContext => ({
    profile: 'simulation',
    clock: input.clock,
    config: input.config,
    evidenceDir: input.evidenceDir,
    simulationAdapters: adapters,
    ...(overrides.reviewAdapters ? { reviewAdapters: overrides.reviewAdapters } : {}),
  });
  const ctx = makeCtx();
  const runSim = async <T>(
    fn: (session: WriterSession) => Promise<T>,
    options: { expectedProfile?: 'simulation' } = {},
  ): Promise<T> => {
    const result = await runWithWriterSession(
      input.targetUrl,
      {
        requireSchema: true,
        expectedProfile: options.expectedProfile ?? 'simulation',
        verifyClock: false,
      },
      fn,
    );
    if (result.busy) throw new Error('unexpected busy writer session');
    return result.value;
  };
  const services: SimulationServices = {
    targetUrl: input.targetUrl,
    db: input.db,
    evidenceDir: input.evidenceDir,
    config: input.config,
    clock: input.clock,
    ctx,
    runSim,
    setClock(instant) {
      input.clock.set(instant);
    },
    async collect(handler) {
      return runSim((session) =>
        collectDailyCurrentDay(session, ctx, { acquisition: makeFixtureAcquisition(handler) }),
      );
    },
    async inspect(interpretationId) {
      return runSim((session) => inspectInterpretation(session, ctx, { interpretationId }));
    },
    async approve(interpretationId, expectedPublicationId) {
      const digest = (await services.inspect(interpretationId)).reviewDigest;
      return runSim((session) =>
        reviewInterpretation(session, ctx, {
          action: 'approve',
          interpretationId,
          actor: 'owner',
          reason: 'manual evidence approval',
          reviewDigest: digest,
          ...(expectedPublicationId ? { expectedPublicationId } : {}),
        }),
      );
    },
    async reject(interpretationId) {
      const digest = (await services.inspect(interpretationId)).reviewDigest;
      return runSim((session) =>
        reviewInterpretation(session, ctx, {
          action: 'reject',
          interpretationId,
          actor: 'owner',
          reason: 'manual rejection',
          reviewDigest: digest,
        }),
      );
    },
    async replay(interpretationId, expectedPublicationId, options = {}) {
      const reviewCtx = makeCtx({ ...(options.reviewAdapters ? { reviewAdapters: options.reviewAdapters } : {}) });
      return runSim((session) =>
        reviewInterpretation(session, reviewCtx, {
          action: 'replay',
          interpretationId,
          actor: 'owner',
          reason: 'offline replay',
          ...(expectedPublicationId ? { expectedPublicationId } : {}),
        }),
      );
    },
    async report(asOf, requestedRange, marketKey) {
      return getOperationCoverage(input.db, {
        marketKey: marketKey ?? 'ru-moscow',
        context: createReadContext(asOf, 'live'),
        profile: simulationReadProfile(),
        ...(requestedRange ? { requestedRange } : {}),
      });
    },
  };
  return services;
}

function bumpDecimalPrice(price: string, deltaRub: bigint): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(price.trim());
  if (!match) return price;
  const increased = (BigInt(match[1]!) + deltaRub).toString();
  return match[2] !== undefined ? `${increased}.${match[2]}` : increased;
}

function changedPriceAdapter(base: Adapter, deltaRub: bigint): Adapter {
  return {
    key: base.key,
    version: base.version,
    decode(scope, capture: Capture): Page {
      const page = base.decode(scope, capture);
      return {
        ...page,
        rows: page.rows.map((row, index) =>
          index === 0 && row.price ? { ...row, price: bumpDecimalPrice(row.price, deltaRub) } : row,
        ),
      };
    },
  };
}

export interface RecoveryScenarioState {
  enrolled: { items: Array<{ sourceKey: string; enrollmentId: string }> };
  d0Collect: CollectionResult;
  d0RegardApproved: ReviewResult;
  d0CitilinkApproved: ReviewResult;
  d0RegardCorrected: ReviewResult;
  d1Collect: CollectionResult;
  d1RegardBad: AttemptResult;
  d1CitilinkGood: AttemptResult;
  d3Collect: CollectionResult;
  d3Regard: AttemptResult;
  d3Citilink: AttemptResult;
  evaluatedAt: string;
}

export interface RecoveryScenario extends SimulationServices {
  target: DatabaseTarget;
  reviewed: MarketConfigSnapshot;
  cleanup(): Promise<void>;
}

export async function createRecoveryScenario(): Promise<{
  scenario: RecoveryScenario;
  state: RecoveryScenarioState;
}> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-recovery-source-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const reviewed = await loadMarketConfigSnapshot();
    const config = await loadTestMarketConfig('ru-moscow', ['regard', 'citilink']);
    const clock = new SimulationClock('2031-03-02T06:10:00.000Z');
    const services = createSimulationServices({
      targetUrl: target.url,
      db,
      evidenceDir,
      config,
      clock,
    });
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(session, services.ctx, {
          actor: 'rehearsal',
          reason: 'simulation provision for recovery scenario',
        }),
    );
    if (opened.busy) throw new Error('unexpected busy during provisioning');
    const scenario: RecoveryScenario = {
      ...services,
      target,
      reviewed,
      cleanup: async () => {
        await closeDb(db);
        await target.stop();
        await rm(evidenceDir, { recursive: true, force: true });
      },
    };

    const enrolled = await services.runSim((session) =>
      enrollSources(session, services.ctx, {
        start: RECOVERY_DATES.d0,
        endBefore: null,
        opensLocal: '09:00',
        actor: 'rehearsal',
        reason: 'enroll reviewed simulation scopes',
      }),
    );

    // D0: three valid fixture pages per source, explicit baseline approval, then one correction.
    services.setClock('2031-03-02T06:10:00.000Z');
    const d0Collect = await services.collect();
    const d0Regard = d0Collect.results.find((row) => row.sourceKey === 'regard')!;
    const d0Citilink = d0Collect.results.find((row) => row.sourceKey === 'citilink')!;
    if (d0Regard.status !== 'review_required' || d0Citilink.status !== 'review_required') {
      throw new Error('D0 baselines did not hold as expected');
    }
    services.setClock('2031-03-02T06:15:00.000Z');
    const d0RegardApproved = await services.approve(d0Regard.interpretationId!);
    const d0CitilinkApproved = await services.approve(d0Citilink.interpretationId!);
    if (!d0RegardApproved.publicationId || !d0CitilinkApproved.publicationId) {
      throw new Error('D0 approval did not publish');
    }
    services.setClock('2031-03-02T06:20:00.000Z');
    const d0RegardCorrected = await services.replay(
      d0RegardApproved.interpretationId,
      d0RegardApproved.publicationId,
      { reviewAdapters: { regard: changedPriceAdapter(new RegardAdapter(), 1000n) } },
    );
    if (d0RegardCorrected.status !== 'published' || !d0RegardCorrected.publicationId) {
      throw new Error('D0 correction replay did not publish');
    }

    // D1: citilink valid/published; regard hard-quarantined with retained captures and no origin stop.
    services.setClock('2031-03-03T06:10:00.000Z');
    const d1Collect = await services.collect(async (input) => {
      if (input.request.productId === '795365') {
        return responseBytes(input, Buffer.from('<html><body>challenge page</body></html>'));
      }
      return responseBytes(input, await fixturePageBytes(input.request.productId));
    });
    const d1RegardBad = d1Collect.results.find((row) => row.sourceKey === 'regard')!;
    const d1CitilinkGood = d1Collect.results.find((row) => row.sourceKey === 'citilink')!;
    if (d1RegardBad.status !== 'quarantined' || d1CitilinkGood.status !== 'published') {
      throw new Error('D1 isolated bad/good structure did not hold');
    }

    // D2 is intentionally left without an invocation (genuine calendar gap).
    // D3: both valid fixture pages and fresh observations for current comparison.
    services.setClock('2031-03-05T06:10:00.000Z');
    const d3Collect = await services.collect();
    const d3Regard = d3Collect.results.find((row) => row.sourceKey === 'regard')!;
    const d3Citilink = d3Collect.results.find((row) => row.sourceKey === 'citilink')!;
    if (d3Regard.status !== 'published' || d3Citilink.status !== 'published') {
      throw new Error('D3 publications did not hold');
    }
    services.setClock(RECOVERY_EVALUATED_AT);
    return {
      scenario,
      state: {
        enrolled,
        d0Collect,
        d0RegardApproved,
        d0CitilinkApproved,
        d0RegardCorrected,
        d1Collect,
        d1RegardBad,
        d1CitilinkGood,
        d3Collect,
        d3Regard,
        d3Citilink,
        evaluatedAt: RECOVERY_EVALUATED_AT,
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
    throw error;
  }
}

export interface HistoryProjectionRow {
  publicationId: string;
  scopeId: string;
  sourceKey: string;
  scheduledFor: string;
  publishedAt: string;
  supersededAt: string | null;
  interpretationId: string;
  interpretationState: string;
  supersedesId: string | null;
  runId: string;
  localDate: string | null;
  attempt: number;
  runStatus: string;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  decisionId: string | null;
  decisionAction: string | null;
  priorInterpretationId: string | null;
  newInterpretationId: string | null;
  priorPublicationId: string | null;
  newPublicationId: string | null;
  observationId: string | null;
  stageId: string | null;
  stageRowKey: string | null;
  listingId: string | null;
  listingKey: string | null;
  sellerKey: string | null;
  configId: string | null;
  boardId: string | null;
  boardSlug: string | null;
  priceMinor: string | null;
  currency: string | null;
  condition: string | null;
  terms: string | null;
  tax: string | null;
  stock: string | null;
  verifiedAt: string | null;
  captureId: string | null;
  captureRequestKey: string | null;
  captureVerifiedAt: string | null;
  captureFetchedAt: string | null;
  bodyHash: string | null;
}

export interface SemanticSnapshot {
  schemaMigrations: Array<{ filename: string; appliedAt: string }>;
  identity: {
    ledgerId: string;
    profile: string;
    schemaContract: number;
    provisionDigest: string | null;
  };
  views: string[];
  tableCounts: Record<string, string>;
  integrity: Record<string, number>;
  history: HistoryProjectionRow[];
  historicalSlot: HistoryProjectionRow[];
  currentShopping: Array<Record<string, unknown>>;
  shoppingTwoSourceConfigs: number;
  coverage: OperationReport;
  sequenceState: IdentitySequenceRow[];
  sequenceSafety: { ok: boolean; violations: string[]; requiredTablesPresent: boolean };
  evidenceReferences: Array<{
    sha256: string;
    storageKey: string;
    sizeBytes: string;
    captureCount: number;
    dispatchCount: number;
  }>;
}

async function readHistoryProjection(db: Db): Promise<HistoryProjectionRow[]> {
  const { sql } = await import('kysely');
  const rows = await sql<{
    publication_id: string;
    scope_id: string;
    source_key: string;
    scheduled_for: Date;
    published_at: Date;
    superseded_at: Date | null;
    interpretation_id: string;
    interpretation_state: string;
    supersedes_id: string | null;
    run_id: string;
    local_date: string | null;
    attempt: number;
    run_status: string;
    adapter_build: string;
    rules_version: string;
    catalog_version: string;
    decision_id: string | null;
    decision_action: string | null;
    prior_interpretation_id: string | null;
    new_interpretation_id: string | null;
    prior_publication_id: string | null;
    new_publication_id: string | null;
    observation_id: string | null;
    stage_id: string | null;
    stage_row_key: string | null;
    listing_id: string | null;
    listing_key: string | null;
    seller_key: string | null;
    config_id: string | null;
    board_id: string | null;
    board_slug: string | null;
    price_minor: string | null;
    currency: string | null;
    condition: string | null;
    terms: string | null;
    tax: string | null;
    stock: string | null;
    verified_at: Date | null;
    capture_id: string | null;
    capture_request_key: string | null;
    capture_verified_at: Date | null;
    capture_fetched_at: Date | null;
    body_hash: string | null;
  }>`
    select
      p.id::text as publication_id,
      p.scope_id::text as scope_id,
      src.key as source_key,
      p.scheduled_for,
      p.published_at,
      p.superseded_at,
      i.id::text as interpretation_id,
      i.state as interpretation_state,
      i.supersedes_id::text as supersedes_id,
      r.id::text as run_id,
      case when r.local_date is null then null else to_char(r.local_date, 'YYYY-MM-DD') end as local_date,
      r.attempt,
      r.status as run_status,
      i.adapter_build,
      i.rules_version,
      i.catalog_version,
      d.id::text as decision_id,
      d.action as decision_action,
      d.prior_interpretation_id::text as prior_interpretation_id,
      d.new_interpretation_id::text as new_interpretation_id,
      d.prior_publication_id::text as prior_publication_id,
      d.new_publication_id::text as new_publication_id,
      o.id::text as observation_id,
      o.stage_id::text as stage_id,
      s.row_key as stage_row_key,
      l.id::text as listing_id,
      l.listing_key,
      sel.key as seller_key,
      o.config_id::text as config_id,
      o.board_id::text as board_id,
      b.slug as board_slug,
      o.price_minor::text as price_minor,
      o.currency,
      o.condition,
      o.terms,
      o.tax,
      o.stock,
      o.verified_at,
      cap.id::text as capture_id,
      cap.request_key as capture_request_key,
      cap.verified_at as capture_verified_at,
      cap.fetched_at as capture_fetched_at,
      cap.body_hash
    from publication p
    join interpretation i on i.id = p.interpretation_id
    join run r on r.id = i.run_id
    join scope sc on sc.id = p.scope_id
    join source src on src.id = sc.source_id
    left join observation o on o.interpretation_id = i.id
    left join stage s on s.id = o.stage_id
    left join listing l on l.id = o.listing_id
    left join seller sel on sel.id = o.seller_id
    left join board b on b.id = o.board_id
    left join stage_evidence se on se.stage_id = o.stage_id
    left join capture cap on cap.id = se.capture_id
    left join ledger_decision d on d.new_interpretation_id = i.id
    order by p.scope_id, p.scheduled_for, p.id, o.id, d.id
  `.execute(db);
  return rows.rows.map((row) => ({
    publicationId: row.publication_id,
    scopeId: row.scope_id,
    sourceKey: row.source_key,
    scheduledFor: new Date(row.scheduled_for).toISOString(),
    publishedAt: new Date(row.published_at).toISOString(),
    supersededAt: row.superseded_at ? new Date(row.superseded_at).toISOString() : null,
    interpretationId: row.interpretation_id,
    interpretationState: row.interpretation_state,
    supersedesId: row.supersedes_id,
    runId: row.run_id,
    localDate: row.local_date,
    attempt: Number(row.attempt),
    runStatus: row.run_status,
    adapterBuild: row.adapter_build,
    rulesVersion: row.rules_version,
    catalogVersion: row.catalog_version,
    decisionId: row.decision_id,
    decisionAction: row.decision_action,
    priorInterpretationId: row.prior_interpretation_id,
    newInterpretationId: row.new_interpretation_id,
    priorPublicationId: row.prior_publication_id,
    newPublicationId: row.new_publication_id,
    observationId: row.observation_id,
    stageId: row.stage_id,
    stageRowKey: row.stage_row_key,
    listingId: row.listing_id,
    listingKey: row.listing_key,
    sellerKey: row.seller_key,
    configId: row.config_id,
    boardId: row.board_id,
    boardSlug: row.board_slug,
    priceMinor: row.price_minor,
    currency: row.currency,
    condition: row.condition,
    terms: row.terms,
    tax: row.tax,
    stock: row.stock,
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    captureId: row.capture_id,
    captureRequestKey: row.capture_request_key,
    captureVerifiedAt: row.capture_verified_at ? new Date(row.capture_verified_at).toISOString() : null,
    captureFetchedAt: row.capture_fetched_at ? new Date(row.capture_fetched_at).toISOString() : null,
    bodyHash: row.body_hash,
  }));
}

async function readIntegrityCounts(db: Db): Promise<Record<string, number>> {
  const { sql } = await import('kysely');
  const result = await sql<{
    orphan_publication: number;
    orphan_interpretation: number;
    orphan_run: number;
    orphan_observation: number;
    orphan_stage_evidence: number;
    orphan_capture: number;
    slots_without_single_active: number;
    published_non_accepted: number;
    published_quarantined_or_failed: number;
  }>`
    select
      (select count(*)::int from publication p
        left join interpretation i on i.id = p.interpretation_id
        left join run r on r.id = i.run_id
        where i.id is null or r.id is null) as orphan_publication,
      (select count(*)::int from interpretation i
        left join run r on r.id = i.run_id where r.id is null) as orphan_interpretation,
      (select count(*)::int from run r
        left join scope s on s.id = r.scope_id where s.id is null) as orphan_run,
      (select count(*)::int from observation o
        left join interpretation i on i.id = o.interpretation_id
        left join stage s on s.id = o.stage_id
        left join listing l on l.id = o.listing_id
        where i.id is null or s.id is null or l.id is null) as orphan_observation,
      (select count(*)::int from stage_evidence se
        left join stage s on s.id = se.stage_id
        left join capture c on c.id = se.capture_id
        where s.id is null or c.id is null) as orphan_stage_evidence,
      (select count(*)::int from capture c
        left join run r on r.id = c.run_id where r.id is null) as orphan_capture,
      (select count(*)::int from (
         select scope_id, scheduled_for from publication group by 1, 2
         having count(*) filter (where superseded_at is null) <> 1
       ) x) as slots_without_single_active,
      (select count(*)::int from publication p
        join interpretation i on i.id = p.interpretation_id
        where i.state <> 'accepted') as published_non_accepted,
      (select count(*)::int from publication p
        join interpretation i on i.id = p.interpretation_id
        where i.state in ('quarantined', 'failed')) as published_quarantined_or_failed
  `.execute(db);
  const row = result.rows[0];
  return {
    orphanPublication: Number(row?.orphan_publication ?? 0),
    orphanInterpretation: Number(row?.orphan_interpretation ?? 0),
    orphanRun: Number(row?.orphan_run ?? 0),
    orphanObservation: Number(row?.orphan_observation ?? 0),
    orphanStageEvidence: Number(row?.orphan_stage_evidence ?? 0),
    orphanCapture: Number(row?.orphan_capture ?? 0),
    slotsWithoutSingleActive: Number(row?.slots_without_single_active ?? 0),
    publishedNonAccepted: Number(row?.published_non_accepted ?? 0),
    publishedQuarantinedOrFailed: Number(row?.published_quarantined_or_failed ?? 0),
  };
}

async function readEvidenceReferences(db: Db): Promise<SemanticSnapshot['evidenceReferences']> {
  const { sql } = await import('kysely');
  const rows = await sql<{
    sha256: string;
    storage_key: string;
    size_bytes: string;
    capture_count: number;
    dispatch_count: number;
  }>`
    select b.sha256, b.storage_key, b.size_bytes::text as size_bytes,
      (select count(*)::int from capture c where c.body_hash = b.sha256) as capture_count,
      (select count(*)::int from dispatch_event d where d.body_hash = b.sha256) as dispatch_count
    from blob b
    where exists(select 1 from capture c where c.body_hash = b.sha256)
       or exists(select 1 from dispatch_event d where d.body_hash = b.sha256)
    order by b.sha256
  `.execute(db);
  return rows.rows.map((row) => ({
    sha256: row.sha256,
    storageKey: row.storage_key,
    sizeBytes: row.size_bytes,
    captureCount: Number(row.capture_count),
    dispatchCount: Number(row.dispatch_count),
  }));
}

export async function captureSemanticSnapshot(
  db: Db,
  input: {
    config: MarketConfig;
    asOf: Date | string;
    range: DateRange;
    marketKey?: string;
    historicalLocalDate?: string;
  },
): Promise<SemanticSnapshot> {
  const marketKey = input.marketKey ?? 'ru-moscow';
  const asOf = new Date(input.asOf);
  const asOfIso = asOf.toISOString();
  const identity = await getLedgerIdentity(db);
  const schemaMigrations = await readSchemaMigrations(db);
  const views = await listPublicViews(db);
  const tableCounts = await readPublicTableCounts(db);
  const integrity = await readIntegrityCounts(db);
  const history = await readHistoryProjection(db);
  const historicalDate = input.historicalLocalDate ?? RECOVERY_DATES.d0;
  const historicalSlot = history.filter((row) => row.localDate === historicalDate && row.sourceKey === 'regard');
  const readContext = createReadContext(asOfIso, 'live');
  const currentShopping: Array<Record<string, unknown>> = [];
  for (const config of input.config.catalogProjection.configs) {
    const configDto = await getOffers(db, {
      marketKey,
      configSlug: config.slug,
      readContext,
    });
    currentShopping.push({
      level: 'config',
      configSlug: config.slug,
      dto: JSON.parse(JSON.stringify(configDto)) as Record<string, unknown>,
    });
    const boards = input.config.catalogProjection.boards.filter((board) => board.configSlug === config.slug);
    for (const board of boards) {
      const boardDto = await getOffers(db, {
        marketKey,
        configSlug: config.slug,
        boardSlug: board.slug,
        readContext,
      });
      currentShopping.push({
        level: 'board',
        configSlug: config.slug,
        boardSlug: board.slug,
        dto: JSON.parse(JSON.stringify(boardDto)) as Record<string, unknown>,
      });
    }
  }
  let shoppingTwoSourceConfigs = 0;
  for (const entry of currentShopping) {
    if (entry.level !== 'config') continue;
    const dto = entry.dto as {
      groups?: Array<{ offers?: Array<{ store?: { key?: string } }> }>;
    };
    const sources = new Set(
      (dto.groups ?? []).flatMap((group) => (group.offers ?? []).map((offer) => offer.store?.key).filter(Boolean)),
    );
    if (sources.size >= 2) shoppingTwoSourceConfigs += 1;
  }
  const coverage = await getOperationCoverage(db, {
    marketKey,
    context: readContext,
    profile: simulationReadProfile(),
    requestedRange: input.range,
  });
  const sequenceState = await readIdentitySequenceState(db);
  const sequenceSafety = assertIdentitySequenceSafety(sequenceState);
  const evidenceReferences = await readEvidenceReferences(db);
  return {
    schemaMigrations,
    identity: {
      ledgerId: identity.ledgerId,
      profile: identity.profile,
      schemaContract: identity.schemaContract,
      provisionDigest: identity.provisionDigest,
    },
    views,
    tableCounts,
    integrity,
    history,
    historicalSlot,
    currentShopping,
    shoppingTwoSourceConfigs,
    coverage: JSON.parse(JSON.stringify(coverage)) as OperationReport,
    sequenceState,
    sequenceSafety,
    evidenceReferences,
  };
}

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

export function compareSemanticSnapshots(
  source: SemanticSnapshot,
  target: SemanticSnapshot,
): {
  ok: boolean;
  checks: Record<string, boolean>;
  calendar: { source: ReturnType<typeof calendarSummary>; target: ReturnType<typeof calendarSummary> };
  counts: { historyRows: number; currentShoppingEntries: number; tables: number };
} {
  const eq = (left: unknown, right: unknown): boolean => canonicalJson(plain(left)) === canonicalJson(plain(right));
  const checks: Record<string, boolean> = {
    migrations:
      eq(source.schemaMigrations, target.schemaMigrations) &&
      source.schemaMigrations.some((row) => row.filename === '0003_live_watchlist.sql'),
    identity: eq(source.identity, target.identity),
    rows:
      eq(source.tableCounts, target.tableCounts) &&
      eq(source.views, target.views) &&
      eq(source.integrity, target.integrity) &&
      Object.values(target.integrity).every((value) => value === 0),
    history: eq(source.history, target.history) && eq(source.historicalSlot, target.historicalSlot),
    shopping:
      eq(source.currentShopping, target.currentShopping) &&
      source.shoppingTwoSourceConfigs >= 1 &&
      target.shoppingTwoSourceConfigs >= 1,
    coverage: eq(source.coverage, target.coverage),
    sequences:
      eq(source.sequenceState, target.sequenceState) &&
      source.sequenceSafety.ok &&
      target.sequenceSafety.ok &&
      source.sequenceSafety.requiredTablesPresent &&
      target.sequenceSafety.requiredTablesPresent,
    evidenceReferences: eq(source.evidenceReferences, target.evidenceReferences),
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    calendar: {
      source: calendarSummary(source.coverage),
      target: calendarSummary(target.coverage),
    },
    counts: {
      historyRows: target.history.length,
      currentShoppingEntries: target.currentShopping.length,
      tables: Object.keys(target.tableCounts).length,
    },
  };
}

export interface ReplayVerificationFacts {
  runMatches: boolean;
  expectedCaptureIds: string[];
  linkedCaptureIds: string[];
  captureLinkMatches: boolean;
  predecessorSuperseded: boolean;
  soleActivePublicationMatches: boolean;
}

export async function readReplayVerification(
  db: Db,
  input: {
    predecessorPublicationId: string;
    replayInterpretationId: string;
    replayPublicationId: string;
    expectedRunId: string;
  },
): Promise<ReplayVerificationFacts> {
  const { sql } = await import('kysely');
  const replayRun = await sql<{ runId: string }>`
    select i.run_id::text as "runId"
    from interpretation i where i.id = ${input.replayInterpretationId}::bigint
  `.execute(db);
  const expectedCaptureRows = await sql<{ captureId: string }>`
    select id::text as "captureId" from capture
    where run_id = ${input.expectedRunId}::bigint order by id
  `.execute(db);
  const linkedCaptureRows = await sql<{ captureId: string }>`
    select distinct se.capture_id::text as "captureId"
    from stage s
    join stage_evidence se on se.stage_id = s.id
    where s.interpretation_id = ${input.replayInterpretationId}::bigint
    order by 1
  `.execute(db);
  const predecessorRow = await sql<{ supersededAt: Date | null }>`
    select superseded_at as "supersededAt" from publication
    where id = ${input.predecessorPublicationId}::bigint
  `.execute(db);
  const activeAfterReplay = await sql<{ id: string; interpretationId: string }>`
    select p.id::text as id, p.interpretation_id::text as "interpretationId"
    from publication p
    where p.scope_id = (select scope_id from publication where id = ${input.predecessorPublicationId}::bigint)
      and p.scheduled_for = (select scheduled_for from publication where id = ${input.predecessorPublicationId}::bigint)
      and p.superseded_at is null
  `.execute(db);
  const expectedCaptureIds = expectedCaptureRows.rows.map((row) => row.captureId);
  const linkedCaptureIds = linkedCaptureRows.rows.map((row) => row.captureId);
  return {
    runMatches: replayRun.rows[0]?.runId === input.expectedRunId,
    expectedCaptureIds,
    linkedCaptureIds,
    captureLinkMatches:
      expectedCaptureIds.length > 0 &&
      linkedCaptureIds.length === expectedCaptureIds.length &&
      linkedCaptureIds.every((id, index) => id === expectedCaptureIds[index]),
    predecessorSuperseded:
      predecessorRow.rows[0] !== undefined && predecessorRow.rows[0].supersededAt !== null,
    soleActivePublicationMatches:
      activeAfterReplay.rows.length === 1 &&
      activeAfterReplay.rows[0]?.id === input.replayPublicationId &&
      activeAfterReplay.rows[0]?.interpretationId === input.replayInterpretationId,
  };
}

export async function verifyRestoredEvidenceClosure(input: {
  manifest: Record<string, any>;
  db: Db;
  evidenceDir: string;
}): Promise<{
  ok: boolean;
  verifiedBodies: number;
  verifiedBytes: string;
  missingFiles: string[];
  mismatchedFiles: string[];
  dbReferencedHashes: string[];
}> {
  const entries: any[] = Array.isArray(input.manifest.evidence?.entries) ? input.manifest.evidence.entries : [];
  let verifiedBodies = 0;
  let verifiedBytes = 0n;
  const missingFiles: string[] = [];
  const mismatchedFiles: string[] = [];
  const backedUpHashes = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== 'backed_up') continue;
    backedUpHashes.add(entry.sha256);
    try {
      const bytes = await readVerifiedEvidence(
        input.evidenceDir,
        `${entry.sha256}.bin`,
        entry.sha256,
        String(entry.sizeBytes),
      );
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== entry.sha256) mismatchedFiles.push(entry.sha256);
      else {
        verifiedBodies += 1;
        verifiedBytes += BigInt(bytes.byteLength);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.startsWith('EVIDENCE_MISSING')) missingFiles.push(entry.sha256);
      else mismatchedFiles.push(entry.sha256);
    }
  }
  const { sql } = await import('kysely');
  const refs = await sql<{ sha256: string }>`
    select distinct body_hash as sha256 from capture where body_hash is not null
    union
    select distinct body_hash as sha256 from dispatch_event where body_hash is not null
    order by 1
  `.execute(input.db);
  const dbReferencedHashes = refs.rows.map((row) => row.sha256);
  const closure = dbReferencedHashes.every((hash) => backedUpHashes.has(hash));
  return {
    ok: missingFiles.length === 0 && mismatchedFiles.length === 0 && closure,
    verifiedBodies,
    verifiedBytes: verifiedBytes.toString(),
    missingFiles,
    mismatchedFiles,
    dbReferencedHashes,
  };
}

export async function copyEvidenceRoot(sourceDir: string, destDir: string): Promise<void> {
  await cp(sourceDir, destDir, { recursive: true, force: false, errorOnExist: true });
  const info = await lstat(destDir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('copied evidence root is not a directory');
  await mkdir(destDir, { recursive: true, mode: 0o700 });
}

export async function listEvidenceFileNames(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

export function sha256FileBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function readEvidenceBytesIfPresent(filePath: string): Promise<Uint8Array | null> {
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

export { createSessionClock };
