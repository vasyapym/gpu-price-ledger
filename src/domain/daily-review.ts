import type { Adapter, SourceScope } from './adapter.js';
import type { DailyContext } from './daily-clock.js';
import { DailyError } from './errors.js';
import { readVerifiedEvidence } from './evidence.js';
import type { Tx } from './executor.js';
import { stageInterpretationTx, type StageCaptureInput } from './interpretation.js';
import { getLedgerIdentity } from './profile-guard.js';
import { publishTx } from './publication.js';
import {
  canonicalJson,
  createReviewedAdapter,
  digestValue,
  type ReviewedBoundary,
  type ReviewedRequiredRequest,
  type ReviewedSourceKey,
} from './reviewed-config.js';
import type { WriterSession } from './writer-session.js';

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
  session: WriterSession,
  runId: string,
  evidenceDir: string,
): Promise<PreloadedCapture[]> {
  const rows = await session.db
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
  action: 'approve' | 'replay';
  interpretationId: string;
  actor: string;
  reason: string;
  expectedPublicationId?: string | null;
}

export interface ReviewResult {
  action: 'approve' | 'replay';
  status: 'published' | 'review_required' | 'quarantined' | 'already_resolved';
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
}

export async function reviewInterpretation(
  session: WriterSession,
  ctx: DailyContext,
  input: ReviewInput,
): Promise<ReviewResult> {
  const actor = input.actor?.trim();
  const reason = input.reason?.trim();
  if (!actor) throw new DailyError('INVALID_USAGE', '--actor must be non-empty');
  if (!reason) throw new DailyError('INVALID_USAGE', '--reason must be non-empty');
  if (!/^[1-9]\d{0,18}$/.test(input.interpretationId)) {
    throw new DailyError('INVALID_USAGE', '--interpretation-id must be a canonical positive decimal bigint ID');
  }
  const expectedPublicationId =
    input.expectedPublicationId === undefined || input.expectedPublicationId === null || input.expectedPublicationId === ''
      ? null
      : input.expectedPublicationId;
  if (expectedPublicationId !== null && !/^[1-9]\d{0,18}$/.test(expectedPublicationId)) {
    throw new DailyError('INVALID_USAGE', '--expected-publication-id must be a canonical positive decimal bigint ID');
  }
  const evidenceDir = ctx.evidenceDir;
  if (!evidenceDir || evidenceDir.trim().length === 0) {
    throw new DailyError('EVIDENCE_DIR_REQUIRED', 'explicit GPU_LEDGER_EVIDENCE_DIR is required for review');
  }
  const expectedOrigin = ctx.profile === 'live' ? 'live_http' : 'simulation';

  // Read-only preflight: load metadata and verify original evidence files outside the transaction.
  const preflight = await loadTarget(session.db, input.interpretationId);
  if (preflight.origin !== expectedOrigin) {
    throw new DailyError('WRONG_PROFILE', `interpretation origin is '${preflight.origin}', expected '${expectedOrigin}'`);
  }
  if (preflight.state === 'building' || preflight.state === 'failed') {
    throw new DailyError('NOT_REVIEWABLE', `interpretation state ${preflight.state} cannot be reviewed`);
  }
  if (input.action === 'approve' && preflight.state !== 'review_required') {
    throw new DailyError('STALE_PREDECESSOR', 'approval requires a review_required candidate');
  }
  const preCaptures = await preloadEvidence(session, preflight.runId, evidenceDir);
  const bytesByCaptureId = new Map(preCaptures.map((capture) => [capture.captureId, capture.bytes]));

  return session.transaction(async (trx) => {
    const identity = await getLedgerIdentity(trx);
    if (identity.profile !== ctx.profile) {
      throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected '${ctx.profile}'`);
    }
    const target = await loadTarget(trx, input.interpretationId);
    if (target.origin !== expectedOrigin) {
      throw new DailyError('WRONG_PROFILE', `interpretation origin is '${target.origin}', expected '${expectedOrigin}'`);
    }
    if (target.state === 'building' || target.state === 'failed') {
      throw new DailyError('NOT_REVIEWABLE', `interpretation state ${target.state} cannot be reviewed`);
    }
    if (input.action === 'approve' && target.state !== 'review_required') {
      throw new DailyError('STALE_PREDECESSOR', 'approval requires a review_required candidate');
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

    // Action-boundary idempotence: a repeated approve/replay resolves the existing decision.
    const existingDecisions = await trx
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
      .where('action', 'in', ['approve', 'correct', 'replay'])
      .orderBy('id', 'desc')
      .execute();
    if (existingDecisions.length > 0) {
      const existing = existingDecisions[0]!;
      const matchesAction =
        input.action === 'approve'
          ? existing.action === 'approve'
          : existing.action === 'correct' || existing.action === 'replay';
      if (!matchesAction) {
        throw new DailyError('ALREADY_RESOLVED', 'prior interpretation has a conflicting review decision');
      }
      if (input.action === 'replay') {
        const storedExpected = existing.expected_publication_id ?? null;
        if (storedExpected !== expectedPublicationId) {
          throw new DailyError('STALE_PREDECESSOR', 'replay expected publication does not match existing decision');
        }
      }
      const newInterp = existing.new_interpretation_id
        ? await trx
            .selectFrom('interpretation')
            .select('state')
            .where('id', '=', existing.new_interpretation_id)
            .executeTakeFirst()
        : undefined;
      const state = newInterp?.state ?? 'quarantined';
      let publicationId = existing.new_publication_id ?? null;
      let supersededPublicationId: string | null = null;
      if (publicationId) {
        const priorPub = existing.prior_publication_id
          ? existing.prior_publication_id
          : null;
        supersededPublicationId = priorPub;
      }
      return {
        action: input.action,
        status: publicationId
          ? ('published' as const)
          : state === 'review_required'
            ? ('review_required' as const)
            : ('quarantined' as const),
        alreadyResolved: true,
        ledgerId: session.ledgerId,
        runId: target.runId,
        interpretationId: existing.new_interpretation_id ?? target.id,
        decisionId: existing.id,
        publicationId,
        supersededPublicationId,
        priorInterpretationId: target.id,
        expectedPublicationId,
        interpretationState: state,
        hardReasons: [],
        holdReasons: [],
      } satisfies ReviewResult;
    }
    if (input.action === 'approve') {
      const successor = await trx
        .selectFrom('interpretation')
        .select('id')
        .where('supersedes_id', '=', target.id)
        .executeTakeFirst();
      if (successor) {
        throw new DailyError('ALREADY_RESOLVED', 'review_required candidate already has a successor interpretation');
      }
    }
    if (!source.enabled) {
      throw new DailyError('POLICY_DISABLED', `source ${source.key} is disabled; review publication refused`);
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
    const currentBoundary = ctx.config.boundary(target.sourceKey as ReviewedSourceKey).boundary;
    if (currentBoundary.comparisonDigest !== boundary.comparisonDigest) {
      throw new DailyError('CONFIG_DRIFT', 'current reviewed comparison boundary differs from original enrollment');
    }

    // Revalidate locked captures and evidence bytes match preflight (immutable provenance).
    const captureRows = await trx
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
      .execute();
    const preByKey = new Map(preCaptures.map((capture) => [capture.captureId, capture]));
    if (captureRows.length !== preCaptures.length) {
      throw new DailyError('EVIDENCE_CORRUPT', 'daily capture set changed during review');
    }
    const stageCaptures: StageCaptureInput[] = [];
    for (const row of captureRows) {
      const pre = preByKey.get(row.id);
      if (
        !pre ||
        !row.body_hash ||
        pre.requestKey !== row.request_key ||
        pre.url !== row.redacted_url ||
        pre.bodyHash !== row.body_hash ||
        pre.storageKey !== row.storage_key ||
        String(row.size_bytes) !== pre.sizeBytes ||
        !bytesByCaptureId.has(row.id)
      ) {
        throw new DailyError('EVIDENCE_CORRUPT', 'daily capture metadata changed during review');
      }
      const headers = (row.headers_safe ?? {}) as { finalUrl?: string };
      const finalUrl = typeof headers.finalUrl === 'string' ? headers.finalUrl : row.redacted_url;
      stageCaptures.push({
        captureId: row.id,
        requestKey: row.request_key,
        url: row.redacted_url,
        finalUrl,
        status: Number(row.status),
        bytes: bytesByCaptureId.get(row.id)!,
        fetchedAt: new Date(row.fetched_at).toISOString(),
        verifiedAt: new Date(row.verified_at).toISOString(),
        bodyHash: row.body_hash,
      });
    }

    const activePub = await trx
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
    const sourceKey = target.sourceKey as ReviewedSourceKey;
    if (input.action === 'approve') {
      adapterBuild = target.adapterBuild;
      rulesVersion = target.rulesVersion;
      catalogVersion = target.catalogVersion;
      if (
        adapterBuild !== currentBoundary.adapterBuild ||
        rulesVersion !== currentBoundary.rulesVersion ||
        catalogVersion !== currentBoundary.catalogVersion
      ) {
        throw new DailyError('REVIEW_INPUT_CHANGED', 'interpretation versions changed; use replay');
      }
      adapter = createReviewedAdapter(adapterBuild);
    } else {
      const override = ctx.reviewAdapters?.[sourceKey];
      adapter = override ?? createReviewedAdapter(currentBoundary.adapterBuild);
      adapterBuild = override ? `${adapter.key}@${adapter.version}` : currentBoundary.adapterBuild;
      rulesVersion = currentBoundary.rulesVersion;
      catalogVersion = currentBoundary.catalogVersion;
    }

    const now = await ctx.clock.wall();
    const priorQuality = target.qualityReport as { candidateFingerprint?: unknown } | null;
    const priorFingerprint =
      priorQuality && typeof priorQuality.candidateFingerprint === 'string'
        ? priorQuality.candidateFingerprint
        : null;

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
      scopeSpec,
      captures: stageCaptures,
      priorInterpretationId: target.id,
      purpose: input.action === 'approve' ? 'approval' : 'correction',
      createdAt: now,
      explicitVerdict:
        input.action === 'approve'
          ? { accept: true }
          : target.state === 'accepted'
            ? { accept: true }
            : undefined,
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
          'REVIEW_INPUT_CHANGED',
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
          action: activePub ? 'correct' : input.action === 'approve' ? 'approve' : 'replay',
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
