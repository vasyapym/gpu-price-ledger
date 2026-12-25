import type { Adapter, SourceScope } from './adapter.js';
import { resolveDailyAdapter, type DailyContext } from './daily-clock.js';
import { DailyError } from './errors.js';
import { readVerifiedEvidence } from './evidence.js';
import type { Tx } from './executor.js';
import { stageInterpretationTx, type StageCaptureInput } from './interpretation.js';
import { getLedgerIdentity } from './profile-guard.js';
import { publishTx } from './publication.js';
import { releaseStopTx } from './source-release.js';
import {
  canonicalJson,
  digestValue,
  type ReviewedBoundary,
  type ReviewedRequiredRequest,
  type ReviewedSourceKey,
} from './reviewed-config.js';
import type { WriterSession } from './writer-session.js';
import { evaluateDailyGateTx } from './watchlist-gate.js';

interface ReviewTargetRow {
  id: string;
  state: string;
  runId: string;
  scopeId: string;
  sourceId: string;
  sourceKey: string;
  policyId: string | null;
  scheduledFor: Date;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  qualityReport: unknown;
  supersedesId: string | null;
  runStatus: string;
  origin: string;
  enrollmentId: string | null;
  localDate: string | null;
  manifest: unknown;
  runPolicyId: string | null;
  runScopeId: string;
  runScheduledFor: Date;
  sourceEnabled: boolean;
  sourceHomepage: string;
  boundary: unknown;
  boundaryDigest: string | null;
  enrollmentPolicyId: string | null;
  timezone: string | null;
}

async function loadTarget(db: WriterSession['db'] | Tx, interpretationId: string): Promise<ReviewTargetRow> {
  const rows = await db
    .selectFrom('interpretation as i')
    .innerJoin('run as r', 'r.id', 'i.run_id')
    .innerJoin('scope as s', 's.id', 'i.scope_id')
    .innerJoin('source as src', 'src.id', 's.source_id')
    .leftJoin('daily_enrollment as e', 'e.id', 'r.enrollment_id')
    .select([
      'i.id',
      'i.state',
      'i.run_id as runId',
      'i.scope_id as scopeId',
      'i.policy_id as policyId',
      'i.scheduled_for as scheduledFor',
      'i.adapter_build as adapterBuild',
      'i.rules_version as rulesVersion',
      'i.catalog_version as catalogVersion',
      'i.quality_report as qualityReport',
      'i.supersedes_id as supersedesId',
      'r.status as runStatus',
      'r.acquisition_origin as origin',
      'r.enrollment_id as enrollmentId',
      'r.local_date as localDate',
      'r.manifest as manifest',
      'r.policy_id as runPolicyId',
      'r.scope_id as runScopeId',
      'r.scheduled_for as runScheduledFor',
      'src.enabled as sourceEnabled',
      'src.homepage as sourceHomepage',
      'src.id as sourceId',
      'src.key as sourceKey',
      'e.boundary as boundary',
      'e.boundary_digest as boundaryDigest',
      'e.policy_id as enrollmentPolicyId',
      'e.timezone as timezone',
    ])
    .where('i.id', '=', interpretationId)
    .executeTakeFirst();
  if (!rows) throw new DailyError('NOT_FOUND', `interpretation not found: ${interpretationId}`);
  return {
    ...rows,
    scheduledFor: new Date(rows.scheduledFor),
    runScheduledFor: new Date(rows.runScheduledFor),
  };
}

interface PreloadedCapture extends StageCaptureInput {
  runId: string;
  storageKey: string;
  sizeBytes: string;
}

async function preloadEvidence(
  db: WriterSession['db'] | Tx,
  runId: string,
  evidenceDir: string,
): Promise<PreloadedCapture[]> {
  const rows = await db
    .selectFrom('capture')
    .innerJoin('blob', 'blob.sha256', 'capture.body_hash')
    .select([
      'capture.id',
      'capture.run_id',
      'capture.request_key',
      'capture.redacted_url',
      'capture.fetched_at',
      'capture.verified_at',
      'capture.status',
      'capture.headers_safe',
      'capture.body_hash',
      'blob.storage_key',
      'blob.size_bytes',
    ])
    .where('capture.run_id', '=', runId)
    .orderBy('capture.request_key', 'asc')
    .execute();
  const captures: PreloadedCapture[] = [];
  for (const row of rows) {
    if (!row.body_hash) throw new DailyError('EVIDENCE_CORRUPT', 'daily capture is missing body hash');
    const headers = (row.headers_safe ?? {}) as { finalUrl?: string };
    const finalUrl = typeof headers.finalUrl === 'string' ? headers.finalUrl : row.redacted_url;
    const bytes = await readVerifiedEvidence(
      evidenceDir,
      row.storage_key,
      row.body_hash,
      String(row.size_bytes),
    );
    captures.push({
      captureId: row.id,
      runId: row.run_id,
      storageKey: row.storage_key,
      sizeBytes: String(row.size_bytes),
      requestKey: row.request_key,
      url: row.redacted_url,
      finalUrl,
      status: Number(row.status),
      bytes,
      fetchedAt: new Date(row.fetched_at).toISOString(),
      verifiedAt: new Date(row.verified_at).toISOString(),
      bodyHash: row.body_hash,
    });
  }
  return captures;
}

function candidateProjection(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = (payload as { candidate?: unknown }).candidate;
  if (!candidate || typeof candidate !== 'object') return null;
  const c = candidate as Record<string, unknown>;
  return {
    itemKey: c.itemKey ?? null,
    listingKey: c.listingKey ?? null,
    sellerKey: c.sellerKey ?? null,
    sellerName: c.sellerName ?? null,
    url: c.url ?? null,
    title: c.title ?? null,
    brand: c.brand ?? null,
    mpn: c.mpn ?? null,
    condition: c.condition ?? null,
    terms: c.terms ?? null,
    tax: c.tax ?? null,
    stock: c.stock ?? null,
    price: c.price ?? null,
    currency: c.currency ?? null,
    shipping: c.shipping ?? null,
    regionEvidence: c.regionEvidence ?? null,
    locator: c.locator ?? null,
  };
}

async function buildReviewedDiff(
  trx: Tx,
  priorInterpretationId: string,
  newInterpretationId: string,
  priorQuality: unknown,
  newQuality: unknown,
): Promise<Record<string, unknown>> {
  const loadStages = async (interpretationId: string) =>
    trx
      .selectFrom('stage')
      .select(['row_key', 'decision', 'reasons', 'payload'])
      .where('interpretation_id', '=', interpretationId)
      .orderBy('row_key')
      .execute();
  const [priorStages, newStages] = await Promise.all([
    loadStages(priorInterpretationId),
    loadStages(newInterpretationId),
  ]);
  const priorByKey = new Map(priorStages.map((row) => [row.row_key, row]));
  const newByKey = new Map(newStages.map((row) => [row.row_key, row]));
  const rowKeys = [...new Set([...priorByKey.keys(), ...newByKey.keys()])].sort();
  const changes: Array<Record<string, unknown>> = [];
  for (const rowKey of rowKeys) {
    const prior = priorByKey.get(rowKey);
    const next = newByKey.get(rowKey);
    const priorProjection = prior
      ? { decision: prior.decision, reasons: prior.reasons, candidate: candidateProjection(prior.payload) }
      : null;
    const nextProjection = next
      ? { decision: next.decision, reasons: next.reasons, candidate: candidateProjection(next.payload) }
      : null;
    if (canonicalJson(priorProjection) !== canonicalJson(nextProjection)) {
      changes.push({ rowKey, prior: priorProjection, updated: nextProjection });
    }
  }
  return {
    format: 1,
    changedRows: changes,
    priorQuality: priorQuality ?? null,
    updatedQuality: newQuality ?? null,
    diffDigest: digestValue({ prior: priorQuality ?? null, updated: newQuality ?? null, changes }),
  };
}

function parseRequiredRequests(manifest: unknown): {
  requiredRequests: ReviewedRequiredRequest[];
  boundaryDigest: string;
  manifest: Record<string, unknown>;
} {
  if (!manifest || typeof manifest !== 'object') {
    throw new DailyError('INTEGRITY_ERROR', 'daily run manifest missing');
  }
  const record = manifest as Record<string, unknown>;
  if (typeof record.boundaryDigest !== 'string' || !Array.isArray(record.expectedRequests)) {
    throw new DailyError('INTEGRITY_ERROR', 'daily run manifest shape invalid');
  }
  const required: ReviewedRequiredRequest[] = [];
  for (const item of record.expectedRequests) {
    if (!item || typeof item !== 'object') throw new DailyError('INTEGRITY_ERROR', 'manifest request invalid');
    const req = item as Record<string, unknown>;
    for (const field of [
      'key',
      'url',
      'origin',
      'productId',
      'mpn',
      'boardSlug',
      'configSlug',
      'sellerKey',
      'requestContextId',
    ]) {
      if (typeof req[field] !== 'string' || (req[field] as string).trim().length === 0) {
        throw new DailyError('INTEGRITY_ERROR', `manifest request missing ${field}`);
      }
    }
    if (req.purpose !== 'product') throw new DailyError('INTEGRITY_ERROR', 'manifest request purpose invalid');
    required.push(req as unknown as ReviewedRequiredRequest);
  }
  if (required.length === 0) throw new DailyError('INTEGRITY_ERROR', 'manifest has no expected requests');
  return { requiredRequests: required, boundaryDigest: record.boundaryDigest, manifest: record };
}

export interface ReviewInput {
  action: 'approve' | 'reject' | 'replay';
  interpretationId: string;
  actor: string;
  reason: string;
  /** Literal lower-case 64-hex digest shown by inspect; required for approve/reject. */
  reviewDigest?: string;
  expectedPublicationId?: string | null;
}

export interface ReviewResult {
  action: 'approve' | 'reject' | 'replay';
  status: 'published' | 'review_required' | 'rejected' | 'quarantined' | 'already_resolved';
  alreadyResolved: boolean;
  ledgerId: string;
  runId: string;
  interpretationId: string;
  decisionId: string;
  publicationId: string | null;
  supersededPublicationId: string | null;
  priorInterpretationId: string;
  expectedPublicationId: string | null;
  interpretationState: string;
  hardReasons: string[];
  holdReasons: string[];
  reviewDigest?: string | null;
}

export interface InspectionResult {
  ledgerId: string;
  profile: string;
  sourceId: string;
  sourceKey: string;
  scopeId: string;
  runId: string;
  interpretationId: string;
  scheduledFor: string;
  localDate: string | null;
  timezone: string | null;
  state: string;
  originalBuild: string;
  originalRules: string;
  originalCatalogVersion: string;
  activeBuild: string;
  activeRules: string;
  activeCatalogVersion: string;
  candidateFingerprint: string;
  manifestDigest: string;
  boundaryDigest: string | null;
  comparisonDigest: string;
  catalogDigest: string;
  policyId: string | null;
  policyDigest: string;
  enabled: boolean;
  expectedSlotPublicationId: string | null;
  expectedCorrectionPublicationId: string | null;
  baselineProjection: unknown;
  originalHoldReasons: string[];
  currentGateReasons: string[];
  holdReasons: string[];
  hardReasons: string[];
  comparisons: unknown[];
  rows: unknown[];
  captures: unknown[];
  evidenceIntegrity: Array<{ captureId: string; requestKey: string; status: string }>;
  disposition: { action: string; decisionId: string; reviewDigest: string | null } | null;
  reviewDigest: string;
  canApprove: boolean;
  canReject: boolean;
  canReplay: boolean;
  approvalRefusal: string | null;
  rejectRefusal: string | null;
}

function requireAuditText(value: string | undefined, label: string): string {
  if (typeof value !== 'string') throw new DailyError('INVALID_USAGE', `${label} must be non-empty`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new DailyError('INVALID_USAGE', `${label} must be non-empty`);
  if (trimmed.length > 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed)) {
    throw new DailyError('INVALID_USAGE', `${label} is too long or contains control characters`);
  }
  return trimmed;
}

function requireCanonicalId(value: string, label: string): string {
  if (!/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new DailyError('INVALID_USAGE', `${label} must be a canonical positive decimal bigint ID`);
  }
  return value;
}

function requireReviewDigest(value: string | undefined): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new DailyError('INVALID_USAGE', '--digest must be a literal lowercase 64-character SHA-256 hex string');
  }
  return value;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').sort() : [];
}

function evidenceErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = message.split(':', 1)[0] ?? '';
  return /^EVIDENCE_[A-Z_]+$/.test(prefix) ? prefix : 'EVIDENCE_CORRUPT';
}

async function buildInspection(
  db: WriterSession['db'] | Tx,
  ledgerId: string,
  ctx: DailyContext,
  target: ReviewTargetRow,
): Promise<InspectionResult> {
  const sourceKey = target.sourceKey as ReviewedSourceKey;
  const currentBoundary = ctx.config.boundary(sourceKey).boundary;
  const manifestInfo = parseRequiredRequests(target.manifest);
  const quality =
    target.qualityReport && typeof target.qualityReport === 'object'
      ? (target.qualityReport as Record<string, unknown>)
      : {};
  const holdReasons = stringArray(quality.holdReasons);
  const hardReasons = stringArray(quality.hardReasons);
  const comparisons = Array.isArray(quality.comparisons) ? quality.comparisons : [];
  const candidateFingerprint =
    typeof quality.candidateFingerprint === 'string' ? quality.candidateFingerprint : '';
  const stages = await db
    .selectFrom('stage')
    .select(['row_key', 'decision', 'reasons', 'payload'])
    .where('interpretation_id', '=', target.id)
    .orderBy('row_key')
    .execute();
  const rows = stages.map((row) => ({
    rowKey: row.row_key,
    decision: row.decision,
    reasons: row.reasons,
    candidate: candidateProjection(row.payload),
  }));
  const captureRows = await db
    .selectFrom('capture')
    .innerJoin('blob', 'blob.sha256', 'capture.body_hash')
    .select([
      'capture.id',
      'capture.run_id',
      'capture.request_key',
      'capture.redacted_url',
      'capture.fetched_at',
      'capture.verified_at',
      'capture.status',
      'capture.headers_safe',
      'capture.body_hash',
      'blob.storage_key',
      'blob.size_bytes',
    ])
    .where('capture.run_id', '=', target.runId)
    .orderBy('capture.request_key', 'asc')
    .orderBy('capture.id', 'asc')
    .execute();
  const captureProjection: Array<Record<string, unknown>> = [];
  const evidenceIntegrity: Array<{ captureId: string; requestKey: string; status: string }> = [];
  for (const row of captureRows) {
    const headers = (row.headers_safe ?? {}) as { finalUrl?: string };
    const finalUrl = typeof headers.finalUrl === 'string' ? headers.finalUrl : row.redacted_url;
    let integrity = 'ok';
    if (!row.body_hash || !row.storage_key) {
      integrity = 'EVIDENCE_CORRUPT';
    } else if (!ctx.evidenceDir) {
      integrity = 'EVIDENCE_MISSING';
    } else {
      try {
        await readVerifiedEvidence(
          ctx.evidenceDir,
          row.storage_key,
          row.body_hash,
          String(row.size_bytes),
        );
      } catch (error) {
        integrity = evidenceErrorCode(error);
      }
    }
    evidenceIntegrity.push({ captureId: row.id, requestKey: row.request_key, status: integrity });
    captureProjection.push({
      captureId: row.id,
      requestKey: row.request_key,
      url: row.redacted_url,
      finalUrl,
      status: Number(row.status),
      fetchedAt: new Date(row.fetched_at).toISOString(),
      verifiedAt: new Date(row.verified_at).toISOString(),
      bodyHash: row.body_hash,
      storageKey: row.storage_key,
      sizeBytes: String(row.size_bytes),
    });
  }
  const activePublication = await db
    .selectFrom('publication')
    .select('id')
    .where('scope_id', '=', target.scopeId)
    .where('scheduled_for', '=', target.scheduledFor)
    .where('superseded_at', 'is', null)
    .executeTakeFirst();
  const existingDecision = await db
    .selectFrom('ledger_decision')
    .select(['id', 'action', 'actor', 'reason', 'detail'])
    .where('prior_interpretation_id', '=', target.id)
    .where('action', 'in', ['approve', 'reject', 'correct', 'replay'])
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const successor = await db
    .selectFrom('interpretation')
    .select('id')
    .where('supersedes_id', '=', target.id)
    .executeTakeFirst();
  let baselineProjection: unknown = null;
  try {
    const baseline = await evaluateDailyGateTx(db, {
      runId: target.runId,
      scopeId: target.scopeId,
      scheduledFor: target.scheduledFor,
      rows: [],
      currency: ctx.config.currency,
    });
    baselineProjection = baseline.baselineProjection;
  } catch {
    baselineProjection = null;
  }
  const evidenceOk = evidenceIntegrity.length > 0 && evidenceIntegrity.every((entry) => entry.status === 'ok');
  const boundary = target.boundary as ReviewedBoundary | null;
  const boundaryOk =
    boundary !== null &&
    typeof boundary === 'object' &&
    target.boundaryDigest === manifestInfo.boundaryDigest &&
    canonicalJson(boundary.expectedRequests ?? null) === canonicalJson(manifestInfo.requiredRequests) &&
    boundary.scope?.sourceKey === target.sourceKey;
  const enrollmentOk =
    target.enrollmentId !== null &&
    target.localDate !== null &&
    target.runScopeId === target.scopeId &&
    target.runScheduledFor.getTime() === target.scheduledFor.getTime() &&
    target.runPolicyId === target.policyId &&
    target.policyId !== null &&
    target.boundaryDigest !== null &&
    target.timezone !== null;
  const buildsMatch =
    target.adapterBuild === currentBoundary.adapterBuild &&
    target.rulesVersion === currentBoundary.rulesVersion &&
    target.catalogVersion === currentBoundary.catalogVersion;
  const comparisonOk = boundary?.comparisonDigest === currentBoundary.comparisonDigest;
  let approvalRefusal: string | null = null;
  if (target.state !== 'review_required') approvalRefusal = 'STALE_PREDECESSOR';
  else if (existingDecision || successor) approvalRefusal = 'REVIEW_CONFLICT';
  else if (!target.sourceEnabled) approvalRefusal = 'POLICY_DISABLED';
  else if (!buildsMatch) approvalRefusal = 'REVIEW_BUILD_CHANGED';
  else if (!boundaryOk || !enrollmentOk) approvalRefusal = 'BOUNDARY_MISMATCH';
  else if (!comparisonOk) approvalRefusal = 'CONFIG_DRIFT';
  else if (!evidenceOk) {
    approvalRefusal = evidenceIntegrity.find((entry) => entry.status !== 'ok')?.status ?? 'EVIDENCE_CORRUPT';
  }
  let rejectRefusal: string | null = null;
  if (target.state !== 'review_required') rejectRefusal = 'STALE_PREDECESSOR';
  else if (existingDecision || successor) rejectRefusal = 'REVIEW_CONFLICT';
  const detailRecord =
    existingDecision?.detail && typeof existingDecision.detail === 'object'
      ? (existingDecision.detail as Record<string, unknown>)
      : null;
  const disposition = existingDecision
    ? {
        action: existingDecision.action,
        decisionId: existingDecision.id,
        reviewDigest:
          typeof detailRecord?.reviewDigest === 'string' ? detailRecord.reviewDigest : null,
      }
    : null;
  const manifestDigest = digestValue(target.manifest ?? null);
  const policyDigest = digestValue(currentBoundary.policy);
  const digestInput = {
    format: 2,
    ledgerId,
    profile: ctx.profile,
    sourceId: target.sourceId,
    scopeId: target.scopeId,
    scheduledFor: target.scheduledFor.toISOString(),
    runId: target.runId,
    interpretationId: target.id,
    state: target.state,
    candidateFingerprint,
    manifestDigest,
    originalBuild: target.adapterBuild,
    originalRules: target.rulesVersion,
    originalCatalogVersion: target.catalogVersion,
    activeBuild: currentBoundary.adapterBuild,
    activeRules: currentBoundary.rulesVersion,
    activeCatalogVersion: currentBoundary.catalogVersion,
    catalogDigest: currentBoundary.catalogDigest,
    boundaryDigest: target.boundaryDigest,
    comparisonDigest: currentBoundary.comparisonDigest,
    policyId: target.policyId,
    policyDigest,
    enabled: target.sourceEnabled,
    expectedSlotPublicationId: activePublication?.id ?? null,
    expectedCorrectionPublicationId: null,
    baselineProjection,
    holdReasons,
    hardReasons,
    comparisons,
    rows,
    captures: captureProjection,
    evidenceIntegrity,
    disposition,
  };
  const reviewDigest = digestValue(digestInput);
  return {
    ledgerId,
    profile: ctx.profile,
    sourceId: target.sourceId,
    sourceKey: target.sourceKey,
    scopeId: target.scopeId,
    runId: target.runId,
    interpretationId: target.id,
    scheduledFor: target.scheduledFor.toISOString(),
    localDate: target.localDate,
    timezone: target.timezone,
    state: target.state,
    originalBuild: target.adapterBuild,
    originalRules: target.rulesVersion,
    originalCatalogVersion: target.catalogVersion,
    activeBuild: currentBoundary.adapterBuild,
    activeRules: currentBoundary.rulesVersion,
    activeCatalogVersion: currentBoundary.catalogVersion,
    candidateFingerprint,
    manifestDigest,
    boundaryDigest: target.boundaryDigest,
    comparisonDigest: currentBoundary.comparisonDigest,
    catalogDigest: currentBoundary.catalogDigest,
    policyId: target.policyId,
    policyDigest,
    enabled: target.sourceEnabled,
    expectedSlotPublicationId: activePublication?.id ?? null,
    expectedCorrectionPublicationId: null,
    baselineProjection,
    originalHoldReasons: holdReasons,
    currentGateReasons: holdReasons,
    holdReasons,
    hardReasons,
    comparisons,
    rows,
    captures: captureProjection,
    evidenceIntegrity,
    disposition,
    reviewDigest,
    canApprove: approvalRefusal === null,
    canReject: rejectRefusal === null,
    canReplay: target.state !== 'building' && target.state !== 'failed',
    approvalRefusal,
    rejectRefusal,
  };
}

export async function inspectInterpretation(
  session: WriterSession,
  ctx: DailyContext,
  input: { interpretationId: string },
): Promise<InspectionResult> {
  const interpretationId = requireCanonicalId(input.interpretationId, '--interpretation-id');
  const target = await loadTarget(session.db, interpretationId);
  const expectedOrigin = ctx.profile === 'live' ? 'live_http' : 'simulation';
  if (target.origin !== expectedOrigin) {
    throw new DailyError('WRONG_PROFILE', `interpretation origin is '${target.origin}', expected '${expectedOrigin}'`);
  }
  const identity = await getLedgerIdentity(session.db);
  if (identity.profile !== ctx.profile) {
    throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected '${ctx.profile}'`);
  }
  return buildInspection(session.db, session.ledgerId, ctx, target);
}

export async function reviewInterpretation(
  session: WriterSession,
  ctx: DailyContext,
  input: ReviewInput,
): Promise<ReviewResult> {
  const actor = requireAuditText(input.actor, '--actor');
  const reason = requireAuditText(input.reason, '--reason');
  const interpretationId = requireCanonicalId(input.interpretationId, '--interpretation-id');
  const expectedPublicationId =
    input.expectedPublicationId === undefined || input.expectedPublicationId === null || input.expectedPublicationId === ''
      ? null
      : requireCanonicalId(input.expectedPublicationId, '--expected-publication-id');
  const suppliedDigest =
    input.action === 'approve' || input.action === 'reject'
      ? requireReviewDigest(input.reviewDigest)
      : null;
  const expectedOrigin = ctx.profile === 'live' ? 'live_http' : 'simulation';

  return session.transaction(async (trx) => {
    const identity = await getLedgerIdentity(trx);
    if (identity.profile !== ctx.profile) {
      throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected '${ctx.profile}'`);
    }
    const target = await loadTarget(trx, interpretationId);
    if (target.origin !== expectedOrigin) {
      throw new DailyError('WRONG_PROFILE', `interpretation origin is '${target.origin}', expected '${expectedOrigin}'`);
    }
    if (target.state === 'building' || target.state === 'failed') {
      throw new DailyError('NOT_REVIEWABLE', `interpretation state ${target.state} cannot be reviewed`);
    }
    await trx.selectFrom('scope').select('id').where('id', '=', target.scopeId).forUpdate().executeTakeFirstOrThrow();
    const source = await trx
      .selectFrom('source')
      .select(['id', 'key', 'enabled', 'homepage', 'store_name'])
      .where('id', '=', target.sourceId)
      .forUpdate()
      .executeTakeFirst();
    if (!source) throw new DailyError('CONFIG_DRIFT', `source ${target.sourceKey} missing`);
    const reviewedSource = ctx.config.sources[target.sourceKey as ReviewedSourceKey];
    if (!reviewedSource) throw new DailyError('UNKNOWN_SOURCE', `source ${target.sourceKey} is not reviewed`);
    if (source.store_name !== reviewedSource.storeName || source.homepage !== reviewedSource.homepage) {
      throw new DailyError('CONFIG_DRIFT', `source ${target.sourceKey} metadata drifted`);
    }
    const sourceKey = target.sourceKey as ReviewedSourceKey;
    const currentBoundary = ctx.config.boundary(sourceKey).boundary;
    if (input.action === 'approve') {
      const enrollmentBoundary = target.boundary as ReviewedBoundary | null;
      const stop = await releaseStopTx(trx, reviewedSource, enrollmentBoundary?.release);
      if (stop) {
        throw new DailyError(stop, `source ${sourceKey} release is stopped: ${stop}`);
      }
    }

    if (input.action === 'approve' || input.action === 'reject') {
      const existingRows = await trx
        .selectFrom('ledger_decision')
        .select([
          'id',
          'action',
          'actor',
          'reason',
          'detail',
          'new_interpretation_id',
          'new_publication_id',
          'expected_publication_id',
          'prior_publication_id',
        ])
        .where('prior_interpretation_id', '=', target.id)
        .where('action', 'in', ['approve', 'reject', 'correct', 'replay'])
        .orderBy('id', 'desc')
        .execute();
      const existing = existingRows[0];
      if (existing) {
        const detail = (existing.detail ?? {}) as Record<string, unknown>;
        const matchesAction = existing.action === input.action;
        const recordedDigest = typeof detail.reviewDigest === 'string' ? detail.reviewDigest : null;
        if (
          !matchesAction ||
          recordedDigest !== suppliedDigest ||
          existing.actor !== actor ||
          existing.reason !== reason
        ) {
          throw new DailyError('REVIEW_CONFLICT', 'prior interpretation already has an incompatible disposition');
        }
        if (input.action === 'reject') {
          return {
            action: 'reject',
            status: 'rejected',
            alreadyResolved: true,
            ledgerId: session.ledgerId,
            runId: target.runId,
            interpretationId: target.id,
            decisionId: existing.id,
            publicationId: null,
            supersededPublicationId: null,
            priorInterpretationId: target.id,
            expectedPublicationId: null,
            interpretationState: 'rejected',
            hardReasons: [],
            holdReasons: [],
            reviewDigest: suppliedDigest,
          } satisfies ReviewResult;
        }
        const newInterp = existing.new_interpretation_id
          ? await trx
              .selectFrom('interpretation')
              .select('state')
              .where('id', '=', existing.new_interpretation_id)
              .executeTakeFirst()
          : undefined;
        return {
          action: 'approve',
          status: 'published',
          alreadyResolved: true,
          ledgerId: session.ledgerId,
          runId: target.runId,
          interpretationId: existing.new_interpretation_id ?? target.id,
          decisionId: existing.id,
          publicationId: existing.new_publication_id ?? null,
          supersededPublicationId: existing.prior_publication_id ?? null,
          priorInterpretationId: target.id,
          expectedPublicationId: existing.expected_publication_id ?? null,
          interpretationState: newInterp?.state ?? 'accepted',
          hardReasons: [],
          holdReasons: [],
          reviewDigest: suppliedDigest,
        } satisfies ReviewResult;
      }
    } else {
      const existingReplayRows = await trx
        .selectFrom('ledger_decision')
        .select([
          'id',
          'action',
          'new_interpretation_id',
          'new_publication_id',
          'expected_publication_id',
          'prior_publication_id',
        ])
        .where('prior_interpretation_id', '=', target.id)
        .where('action', 'in', ['correct', 'replay'])
        .orderBy('id', 'desc')
        .execute();
      const existing = existingReplayRows[0];
      if (existing) {
        const storedExpected = existing.expected_publication_id ?? null;
        if (storedExpected !== expectedPublicationId) {
          throw new DailyError('STALE_PREDECESSOR', 'replay expected publication does not match existing decision');
        }
        const newInterp = existing.new_interpretation_id
          ? await trx
              .selectFrom('interpretation')
              .select('state')
              .where('id', '=', existing.new_interpretation_id)
              .executeTakeFirst()
          : undefined;
        const state = newInterp?.state ?? 'quarantined';
        const publicationId = existing.new_publication_id ?? null;
        return {
          action: 'replay',
          status: publicationId
            ? 'published'
            : state === 'review_required'
              ? 'review_required'
              : 'quarantined',
          alreadyResolved: true,
          ledgerId: session.ledgerId,
          runId: target.runId,
          interpretationId: existing.new_interpretation_id ?? target.id,
          decisionId: existing.id,
          publicationId,
          supersededPublicationId: existing.prior_publication_id ?? null,
          priorInterpretationId: target.id,
          expectedPublicationId,
          interpretationState: state,
          hardReasons: [],
          holdReasons: [],
        } satisfies ReviewResult;
      }
      const successor = await trx
        .selectFrom('interpretation')
        .select('id')
        .where('supersedes_id', '=', target.id)
        .executeTakeFirst();
      if (successor) {
        throw new DailyError('REVIEW_CONFLICT', 'target interpretation already has a successor without replay decision');
      }
    }

    if (input.action === 'reject') {
      const inspection = await buildInspection(trx, session.ledgerId, ctx, target);
      if (!inspection.canReject) {
        throw new DailyError(inspection.rejectRefusal ?? 'REVIEW_CONFLICT', 'rejection is not eligible for this target');
      }
      if (inspection.reviewDigest !== suppliedDigest) {
        throw new DailyError('REVIEW_STALE', 'review digest does not match current inspection facts');
      }
      const now = await ctx.clock.wall();
      const decision = await trx
        .insertInto('ledger_decision')
        .values({
          action: 'reject',
          actor,
          reason,
          decided_at: now,
          source_id: target.sourceId,
          enrollment_id: target.enrollmentId,
          prior_interpretation_id: target.id,
          new_interpretation_id: null,
          prior_publication_id: null,
          new_publication_id: null,
          expected_publication_id: null,
          detail: {
            reviewDigest: suppliedDigest,
            priorState: target.state,
            evidenceIntegrity: inspection.evidenceIntegrity,
            baselineProjection: inspection.baselineProjection,
          },
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return {
        action: 'reject',
        status: 'rejected',
        alreadyResolved: false,
        ledgerId: session.ledgerId,
        runId: target.runId,
        interpretationId: target.id,
        decisionId: decision.id,
        publicationId: null,
        supersededPublicationId: null,
        priorInterpretationId: target.id,
        expectedPublicationId: null,
        interpretationState: 'rejected',
        hardReasons: inspection.hardReasons,
        holdReasons: inspection.holdReasons,
        reviewDigest: suppliedDigest,
      } satisfies ReviewResult;
    }

    if (input.action === 'approve') {
      const inspection = await buildInspection(trx, session.ledgerId, ctx, target);
      if (!inspection.canApprove) {
        const refusal = inspection.approvalRefusal ?? 'REVIEW_STALE';
        throw new DailyError(
          refusal,
          refusal === 'POLICY_DISABLED'
            ? `source ${source.key} is disabled; approval refused`
            : `approval is not eligible for this target (${refusal})`,
        );
      }
      if (inspection.reviewDigest !== suppliedDigest) {
        throw new DailyError('REVIEW_STALE', 'review digest does not match current inspection facts');
      }
    }

    if (!source.enabled) {
      throw new DailyError('POLICY_DISABLED', `source ${source.key} is disabled; review publication refused`);
    }
    const targetQuality =
      target.qualityReport && typeof target.qualityReport === 'object'
        ? (target.qualityReport as Record<string, unknown>)
        : {};
    const targetHardReasons = stringArray(targetQuality.hardReasons);
    // One-time reviewed exception (2026-12-20): allow the Regard interpretation quarantined
    // solely for REGION_EVIDENCE_UNVERIFIED to be replayed offline under the existing pinned
    // boundary for the reviewed Moscow town-evidence rule. Explicit digest approval still gates
    // any publication. Other unpublished hold/quarantine replays still require a build change.
    const regionEvidenceQuarantineReplay =
      target.state === 'quarantined' &&
      target.sourceKey === 'regard' &&
      targetHardReasons.length > 0 &&
      targetHardReasons.every((reason) => reason === 'REGION_EVIDENCE_UNVERIFIED');
    if (
      (target.state === 'review_required' || target.state === 'rejected' || target.state === 'quarantined') &&
      input.action === 'replay' &&
      ctx.profile === 'live' &&
      target.adapterBuild === currentBoundary.adapterBuild &&
      target.rulesVersion === currentBoundary.rulesVersion &&
      target.catalogVersion === currentBoundary.catalogVersion &&
      !regionEvidenceQuarantineReplay
    ) {
      throw new DailyError('REVIEW_BUILD_CHANGED', 'replay of an unpublished hold/quarantine requires a reviewed build/rules change');
    }

    const manifestInfo = parseRequiredRequests(target.manifest);
    if (
      target.enrollmentId === null ||
      target.localDate === null ||
      target.runScopeId !== target.scopeId ||
      target.runScheduledFor.getTime() !== target.scheduledFor.getTime() ||
      target.runPolicyId !== target.policyId ||
      target.policyId === null ||
      target.boundaryDigest === null ||
      target.timezone === null
    ) {
      throw new DailyError('INTEGRITY_ERROR', 'daily interpretation is not bound to its original run/enrollment');
    }
    if (!target.boundary) throw new DailyError('INTEGRITY_ERROR', 'daily enrollment boundary missing');
    if (target.boundaryDigest !== manifestInfo.boundaryDigest) {
      throw new DailyError('INTEGRITY_ERROR', 'run manifest boundary digest differs from pinned enrollment');
    }
    const boundary = target.boundary as ReviewedBoundary;
    if (
      canonicalJson(boundary.expectedRequests) !== canonicalJson(manifestInfo.requiredRequests) ||
      boundary.scope.sourceKey !== target.sourceKey
    ) {
      throw new DailyError('BOUNDARY_MISMATCH', 'run manifest differs from pinned enrollment boundary');
    }
    const boundaryScope = boundary.scope;
    const scopeSpec: SourceScope = {
      sourceKey: boundaryScope.sourceKey,
      country: boundaryScope.country,
      region: boundaryScope.region,
      locale: boundaryScope.locale,
      channel: boundaryScope.channel,
      assortment: boundaryScope.assortment,
      boundaryVersion: boundaryScope.boundaryVersion,
      timezone: target.timezone,
    };
    if (currentBoundary.comparisonDigest !== boundary.comparisonDigest) {
      throw new DailyError('CONFIG_DRIFT', 'current reviewed comparison boundary differs from original enrollment');
    }
    if (!ctx.evidenceDir || ctx.evidenceDir.trim().length === 0) {
      throw new DailyError('EVIDENCE_DIR_REQUIRED', 'explicit GPU_LEDGER_EVIDENCE_DIR is required for review');
    }
    let preloadedCaptures: PreloadedCapture[];
    try {
      preloadedCaptures = await preloadEvidence(trx, target.runId, ctx.evidenceDir);
    } catch (error) {
      const code = evidenceErrorCode(error);
      throw new DailyError(code, `retained evidence is unavailable or corrupt (${code})`);
    }
    const stageCaptures: StageCaptureInput[] = preloadedCaptures.map((capture) => ({
      captureId: capture.captureId,
      requestKey: capture.requestKey,
      url: capture.url,
      finalUrl: capture.finalUrl,
      status: capture.status,
      bytes: capture.bytes,
      fetchedAt: capture.fetchedAt,
      verifiedAt: capture.verifiedAt,
      bodyHash: capture.bodyHash,
    }));

    let activePub:
      | { id: string; interpretation_id: string }
      | undefined;
    activePub = await trx
      .selectFrom('publication')
      .select(['id', 'interpretation_id'])
      .where('scope_id', '=', target.scopeId)
      .where('scheduled_for', '=', target.scheduledFor)
      .where('superseded_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (expectedPublicationId !== null) {
      if (!activePub || activePub.id !== expectedPublicationId) {
        throw new DailyError('STALE_PREDECESSOR', 'expected publication is not the active publication for this slot');
      }
    }
    if (activePub && expectedPublicationId === null) {
      throw new DailyError('STALE_PREDECESSOR', 'active publication requires explicit expected publication id');
    }

    let adapter: Adapter;
    let adapterBuild: string;
    let rulesVersion: string;
    let catalogVersion: string;
    if (input.action === 'approve') {
      adapterBuild = target.adapterBuild;
      rulesVersion = target.rulesVersion;
      catalogVersion = target.catalogVersion;
      adapter = resolveDailyAdapter(ctx, adapterBuild, sourceKey, { review: true });
    } else {
      adapter = resolveDailyAdapter(ctx, currentBoundary.adapterBuild, sourceKey, { review: true });
      adapterBuild = currentBoundary.adapterBuild;
      rulesVersion = currentBoundary.rulesVersion;
      catalogVersion = currentBoundary.catalogVersion;
    }

    const now = await ctx.clock.wall();
    const priorQuality = target.qualityReport as { candidateFingerprint?: unknown } | null;
    const priorFingerprint =
      priorQuality && typeof priorQuality.candidateFingerprint === 'string'
        ? priorQuality.candidateFingerprint
        : null;
    const purpose =
      input.action === 'approve'
        ? 'approval'
        : target.state === 'accepted'
          ? 'correction'
          : 'replay';
    const staged = await stageInterpretationTx(trx, {
      runId: target.runId,
      scopeId: target.scopeId,
      sourceId: target.sourceId,
      sourceKey: target.sourceKey,
      policyId: target.policyId,
      scheduledFor: target.scheduledFor,
      adapter,
      adapterBuild,
      rulesVersion,
      catalogVersion,
      expectedRequests: manifestInfo.requiredRequests,
      requiredRequests: manifestInfo.requiredRequests,
      daily: true,
      marketCountry: scopeSpec.country,
      marketRegion: scopeSpec.region,
      marketKey: ctx.config.marketKey,
      listingRows: reviewedSource.listingRows,
      marketCurrency: ctx.config.currency,
      scopeSpec,
      captures: stageCaptures,
      priorInterpretationId: target.id,
      priorInterpretationState: target.state,
      purpose,
      createdAt: now,
      ...(input.action === 'approve'
        ? {
            approvalAuthorization: {
              reviewDigest: suppliedDigest!,
              priorInterpretationId: target.id,
            },
          }
        : {}),
      baseline: null,
      expectedSourceSellerKey: reviewedSource.sellerKey,
    });

    if (input.action === 'approve') {
      if (staged.state !== 'accepted') {
        throw new DailyError(
          'HARD_GATE',
          `approval cannot waive hard gates (${staged.hardReasons.join(', ') || staged.state})`,
          { hardReasons: staged.hardReasons, stagedState: staged.state },
        );
      }
      if (priorFingerprint === null || staged.candidateFingerprint !== priorFingerprint) {
        throw new DailyError(
          'REVIEW_STALE',
          're-decoded candidate fingerprint changed; replay is required instead of approval',
        );
      }
    }

    const diff = await buildReviewedDiff(
      trx,
      target.id,
      staged.interpretationId,
      target.qualityReport,
      staged.qualityReport,
    );

    if (staged.state === 'accepted') {
      const mode =
        activePub !== undefined
          ? {
              kind: 'correction' as const,
              priorInterpretationId: target.id,
              expectedPublicationId: activePub.id,
              actor,
              reason,
            }
          : input.action === 'approve'
            ? {
                kind: 'approval' as const,
                priorInterpretationId: target.id,
                actor,
                reason,
                expectedPublicationId: null,
              }
            : {
                kind: 'replay_initial' as const,
                priorInterpretationId: target.id,
                actor,
                reason,
                expectedPublicationId: null,
              };
      const publication = await publishTx(
        trx,
        {
          interpretationId: staged.interpretationId,
          scopeId: target.scopeId,
          scheduledFor: target.scheduledFor,
          mode,
        },
        now,
      );
      const decision = await trx
        .insertInto('ledger_decision')
        .values({
          action: input.action === 'approve' ? 'approve' : activePub ? 'correct' : 'replay',
          actor,
          reason,
          decided_at: now,
          source_id: target.sourceId,
          enrollment_id: target.enrollmentId,
          prior_interpretation_id: target.id,
          new_interpretation_id: staged.interpretationId,
          prior_publication_id: activePub?.id ?? null,
          new_publication_id: publication.publicationId,
          expected_publication_id: activePub ? expectedPublicationId : null,
          detail: {
            requestedAction: input.action,
            ...(suppliedDigest ? { reviewDigest: suppliedDigest } : {}),
            publicationMode: mode.kind,
            priorState: target.state,
            newState: staged.state,
            priorVersions: {
              adapterBuild: target.adapterBuild,
              rulesVersion: target.rulesVersion,
              catalogVersion: target.catalogVersion,
            },
            newVersions: { adapterBuild, rulesVersion, catalogVersion },
            citation: {
              expectedPublicationId,
              activePublicationId: activePub?.id ?? null,
            },
            publicationId: publication.publicationId,
            supersededPublicationId: publication.supersededPublicationId,
            alreadyPublished: publication.alreadyPublished,
            hardReasons: staged.hardReasons,
            holdReasons: staged.holdReasons,
            candidateFingerprint: staged.candidateFingerprint,
            diff,
          },
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return {
        action: input.action,
        status: 'published',
        alreadyResolved: false,
        ledgerId: session.ledgerId,
        runId: target.runId,
        interpretationId: staged.interpretationId,
        decisionId: decision.id,
        publicationId: publication.publicationId,
        supersededPublicationId: publication.supersededPublicationId,
        priorInterpretationId: target.id,
        expectedPublicationId,
        interpretationState: staged.state,
        hardReasons: staged.hardReasons,
        holdReasons: staged.holdReasons,
        ...(suppliedDigest ? { reviewDigest: suppliedDigest } : {}),
      } satisfies ReviewResult;
    }

    if (input.action === 'approve') {
      throw new DailyError('HARD_GATE', 'approval could not produce an accepted interpretation');
    }
    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'replay',
        actor,
        reason,
        decided_at: now,
        source_id: target.sourceId,
        enrollment_id: target.enrollmentId,
        prior_interpretation_id: target.id,
        new_interpretation_id: staged.interpretationId,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: activePub ? activePub.id : null,
        detail: {
          requestedAction: input.action,
          priorState: target.state,
          newState: staged.state,
          priorVersions: {
            adapterBuild: target.adapterBuild,
            rulesVersion: target.rulesVersion,
            catalogVersion: target.catalogVersion,
          },
          newVersions: { adapterBuild, rulesVersion, catalogVersion },
          expectedPublicationId,
          activePublicationId: activePub?.id ?? null,
          hardReasons: staged.hardReasons,
          holdReasons: staged.holdReasons,
          candidateFingerprint: staged.candidateFingerprint,
          diff,
        },
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      action: input.action,
      status: staged.state === 'review_required' ? 'review_required' : 'quarantined',
      alreadyResolved: false,
      ledgerId: session.ledgerId,
      runId: target.runId,
      interpretationId: staged.interpretationId,
      decisionId: decision.id,
      publicationId: null,
      supersededPublicationId: null,
      priorInterpretationId: target.id,
      expectedPublicationId,
      interpretationState: staged.state,
      hardReasons: staged.hardReasons,
      holdReasons: staged.holdReasons,
    } satisfies ReviewResult;
  });
}
