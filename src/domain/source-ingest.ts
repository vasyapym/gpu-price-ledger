import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Adapter, Capture, Issue, RequestSpec, SourceScope } from './adapter.js';
import { ensureBinding, resolveBoardByMpn, resolveConfigByIdentityEvidence } from './catalog.js';
import { saveEvidence } from './evidence.js';
import { parseMoney } from './money.js';
import {
  ensureListing,
  ensureMarket,
  ensurePolicy,
  ensureScope,
  ensureSeller,
  ensureSource,
  ensureSourceSeller,
} from './registry.js';

export interface SourceDefinition {
  market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  source: {
    key: string;
    storeName: string;
    homepage: string;
    enabled: boolean;
    policyVersion: number;
    rights: string;
    trustClass: 'A' | 'B' | 'C';
  };
  scope: {
    locale: string;
    channel: string;
    assortment: string;
    boundaryVersion: number;
    region: string | null;
  };
}

export interface SnapshotCaptureInput {
  requestKey: string;
  url: string;
  finalUrl: string;
  status: number;
  bytes: Uint8Array;
  fetchedAt: string;
  verifiedAt: string;
}

export interface SnapshotIngestInput {
  definition: SourceDefinition;
  scheduledFor: string;
  adapter: Adapter;
  adapterBuild?: string;
  rulesVersion: string;
  catalogVersion: string;
  expectedRequests: RequestSpec[];
  captures: SnapshotCaptureInput[];
  evidenceDir: string;
}

export interface SnapshotIngestResult {
  status: 'published' | 'already_published' | 'quarantined' | 'failed';
  scopeId: string;
  scheduledFor: string;
  runId: string | null;
  interpretationId: string | null;
  publicationId: string | null;
  offersAccepted: number;
  offersReview: number;
  offersExcluded: number;
  issues: Issue[];
}

interface ExistingCaptureInput {
  requestKey: string;
  url: string;
  finalUrl: string;
  status: number;
  bytes: Uint8Array;
  fetchedAt: string;
  verifiedAt: string;
  existingCaptureId: string;
}

interface ProcessParams {
  scopeId: string;
  sourceId: string;
  policyId: string | null;
  sourceKey: string;
  marketCountry: string;
  scopeSpec: SourceScope;
  scheduledFor: Date;
  adapter: Adapter;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  expectedRequests: RequestSpec[];
  captures: Array<SnapshotCaptureInput | ExistingCaptureInput>;
  liveEvidence: Map<string, { sha256: string; storageKey: string; sizeBytes: string }>;
  attempt: number;
  supersedesId: string | null;
  replay: boolean;
}

interface ProcessResult {
  status: 'accepted' | 'quarantined';
  runId: string;
  interpretationId: string;
  offersAccepted: number;
  offersReview: number;
  offersExcluded: number;
  issues: Issue[];
  publishedAt: Date;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isExistingCapture(capture: SnapshotCaptureInput | ExistingCaptureInput): capture is ExistingCaptureInput {
  return 'existingCaptureId' in capture;
}

function captureDigest(captures: Array<SnapshotCaptureInput | ExistingCaptureInput>): string {
  const manifest = captures
    .map((capture) => `${capture.requestKey}:${sha256Hex(Buffer.from(capture.bytes).toString('base64'))}`)
    .sort();
  return sha256Hex(manifest.join('\n'));
}

async function nextAttempt(db: Db, scopeId: string, scheduledFor: Date): Promise<number> {
  const maxAttempt = await db
    .selectFrom('run')
    .select(sql<number | null>`max(attempt)::int`.as('maxAttempt'))
    .where('scope_id', '=', scopeId)
    .where('scheduled_for', '=', scheduledFor)
    .executeTakeFirst();
  return Number(maxAttempt?.maxAttempt ?? 0) + 1;
}

async function processInterpretation(db: Db, params: ProcessParams): Promise<ProcessResult> {
  return db.transaction().execute(async (trx) => {
    const run = await trx
      .insertInto('run')
      .values({
        scope_id: params.scopeId,
        scheduled_for: params.scheduledFor,
        attempt: params.attempt,
        policy_id: params.policyId,
        status: 'running',
        started_at: params.scheduledFor,
        finished_at: null,
        manifest: {
          adapterBuild: params.adapterBuild,
          rulesVersion: params.rulesVersion,
          catalogVersion: params.catalogVersion,
          expectedRequests: params.expectedRequests,
          captureDigest: captureDigest(params.captures),
          replay: params.replay,
        },
        stats: {},
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const captureIds = new Map<string, string>();
    const capturesByKey = new Map<string, SnapshotCaptureInput | ExistingCaptureInput>();
    for (const capture of params.captures) {
      if (capturesByKey.has(capture.requestKey)) {
        throw new Error(`duplicate capture requestKey: ${capture.requestKey}`);
      }
      capturesByKey.set(capture.requestKey, capture);
      if (isExistingCapture(capture)) {
        captureIds.set(capture.requestKey, capture.existingCaptureId);
      } else {
        const saved = params.liveEvidence.get(capture.requestKey);
        if (!saved) throw new Error(`missing saved evidence for ${capture.requestKey}`);
        await trx
          .insertInto('blob')
          .values({
            sha256: saved.sha256,
            storage_key: saved.storageKey,
            size_bytes: saved.sizeBytes,
            created_at: new Date(capture.fetchedAt),
            retain_until: null,
          })
          .onConflict((oc) => oc.column('sha256').doNothing())
          .execute();
        const inserted = await trx
          .insertInto('capture')
          .values({
            run_id: run.id,
            request_key: capture.requestKey,
            fetched_at: new Date(capture.fetchedAt),
            verified_at: new Date(capture.verifiedAt),
            status: capture.status,
            redacted_url: capture.url,
            body_hash: saved.sha256,
            headers_safe: { finalUrl: capture.finalUrl },
            prior_capture_id: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        captureIds.set(capture.requestKey, inserted.id);
      }
    }

    const interpretation = await trx
      .insertInto('interpretation')
      .values({
        run_id: run.id,
        scope_id: params.scopeId,
        scheduled_for: params.scheduledFor,
        adapter_build: params.adapterBuild,
        rules_version: params.rulesVersion,
        catalog_version: params.catalogVersion,
        policy_id: params.policyId,
        created_at: params.scheduledFor,
        state: 'building',
        quality_report: {},
        supersedes_id: params.supersedesId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const issues: Issue[] = [];
    let offersAccepted = 0;
    let offersReview = 0;
    let offersExcluded = 0;
    const acceptedObservations: Array<Record<string, unknown>> = [];
    const acceptedByRequest = new Set<string>();

    for (const expected of params.expectedRequests) {
      const capture = capturesByKey.get(expected.key);
      if (!capture) {
        issues.push({
          code: 'MISSING_REQUEST',
          severity: 'scope',
          locator: expected.key,
          detail: `expected capture missing for ${expected.url}`,
        });
        continue;
      }
      if (capture.status !== 200) {
        issues.push({
          code: 'HTTP_STATUS',
          severity: 'scope',
          locator: expected.key,
          detail: `capture status ${capture.status} for ${expected.url}`,
        });
        continue;
      }
      const adapterCapture: Capture = {
        requestKey: capture.requestKey,
        url: capture.url,
        finalUrl: capture.finalUrl,
        status: capture.status,
        bytes: capture.bytes,
        fetchedAt: capture.fetchedAt,
        verifiedAt: capture.verifiedAt,
      };
      const page = params.adapter.decode(params.scopeSpec, adapterCapture);
      issues.push(...page.issues);
      if (page.rows.length === 0) {
        issues.push({
          code: 'NO_ROWS',
          severity: 'scope',
          locator: expected.key,
          detail: `decoder returned no rows for ${expected.url}`,
        });
      }
      if (page.rows.length > 1) {
        issues.push({
          code: 'UNEXPECTED_ROW_COUNT',
          severity: 'scope',
          locator: expected.key,
          detail: `watchlist product page returned ${page.rows.length} rows; expected 1`,
        });
      }
      const captureId = captureIds.get(expected.key);
      if (!captureId) throw new Error(`capture id missing for ${expected.key}`);
      for (const [rowIndex, candidate] of page.rows.entries()) {
        const rowKey = `${expected.key}:${candidate.listingKey}:${candidate.sellerKey}:${rowIndex}`;
        const reasons: string[] = [];
        let priceMinor: string | null = null;
        let shippingMinor: string | null = null;
        if (!candidate.price || !candidate.currency) {
          reasons.push('PRICE_MISSING');
        } else {
          try {
            priceMinor = parseMoney(candidate.price, candidate.currency).minor;
            if (candidate.shipping !== null) {
              shippingMinor = parseMoney(candidate.shipping, candidate.currency, { allowZero: true }).minor;
            }
          } catch {
            reasons.push('PRICE_INVALID');
          }
        }
        let identity = candidate.mpn ? await resolveBoardByMpn(trx, candidate.mpn) : null;
        if (!identity) identity = await resolveConfigByIdentityEvidence(trx, candidate.title);
        let bindingId: string | null = null;
        if (!identity) {
          reasons.push('IDENTITY_UNRESOLVED');
        } else {
          const via = identity.via === 'board' ? `MPN ${candidate.mpn ?? ''}`.trim() : 'unique configuration attributes';
          const binding = await ensureBinding(trx, {
            sourceId: params.sourceId,
            itemKey: candidate.itemKey,
            identity,
            actor: `adapter:${params.adapter.key}@${params.adapter.version}`,
            reason: `catalog ${via} match`,
          });
          bindingId = binding.bindingId;
          if (binding.decision === 'conflict') reasons.push('IDENTITY_BINDING_CONFLICT');
        }
        const decision: 'accepted' | 'review' | 'excluded' =
          reasons.length === 0 && identity !== null ? 'accepted' : 'review';
        if (decision === 'accepted') offersAccepted += 1;
        else offersReview += 1;

        const stage = await trx
          .insertInto('stage')
          .values({
            interpretation_id: interpretation.id,
            row_key: rowKey,
            payload: { candidate },
            decision,
            reasons,
            binding_id: bindingId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('stage_evidence')
          .values({
            stage_id: stage.id,
            capture_id: captureId,
            locator: candidate.locator,
            field_map: { mpn: candidate.mpn ?? '', url: candidate.url },
          })
          .execute();

        if (decision === 'accepted' && identity !== null && priceMinor !== null && candidate.currency !== null) {
          const sellerId = await ensureSeller(trx, {
            sourceKey: params.sourceKey,
            sellerKey: candidate.sellerKey,
            sellerName: candidate.sellerName,
            homeCountry: params.marketCountry,
          });
          const sourceSellerId = await ensureSourceSeller(trx, params.sourceId, candidate.sellerKey, sellerId);
          const listing = await ensureListing(trx, {
            sourceId: params.sourceId,
            listingKey: candidate.listingKey,
            sourceSellerId,
            itemKey: candidate.itemKey,
          });
          if (listing.conflict) {
            await trx
              .updateTable('stage')
              .set({ decision: 'review', reasons: ['LISTING_KEY_REUSED'] })
              .where('id', '=', stage.id)
              .execute();
            offersAccepted -= 1;
            offersReview += 1;
            continue;
          }
          acceptedByRequest.add(expected.key);
          acceptedObservations.push({
            interpretation_id: interpretation.id,
            listing_id: listing.listingId,
            stage_id: stage.id,
            config_id: identity.configId,
            board_id: identity.boardId,
            seller_id: sellerId,
            url: candidate.url,
            verified_at: new Date(capture.verifiedAt),
            source_updated_at: candidate.sourceUpdatedAt ? new Date(candidate.sourceUpdatedAt) : null,
            condition: candidate.condition,
            terms: candidate.terms,
            stock: candidate.stock,
            price_minor: priceMinor,
            currency: candidate.currency,
            tax: candidate.tax,
            shipping_minor: shippingMinor,
            match_kind: identity.via === 'board' ? 'board' : 'config',
          });
        }
      }
    }

    const complete =
      issues.length === 0 &&
      params.expectedRequests.length > 0 &&
      params.expectedRequests.every((request) => acceptedByRequest.has(request.key)) &&
      offersAccepted === params.expectedRequests.length;
    const state: 'accepted' | 'quarantined' = complete ? 'accepted' : 'quarantined';
    if (complete) {
      for (const observation of acceptedObservations) {
        await trx.insertInto('observation').values(observation as never).execute();
      }
    }
    const qualityReport = {
      expectedRequests: params.expectedRequests.length,
      staged: offersAccepted + offersReview + offersExcluded,
      accepted: offersAccepted,
      review: offersReview,
      excluded: offersExcluded,
      issues,
      replay: params.replay,
    };
    await trx
      .updateTable('interpretation')
      .set({ state, quality_report: qualityReport })
      .where('id', '=', interpretation.id)
      .execute();
    await trx
      .updateTable('run')
      .set({
        status: complete ? 'completed' : 'quarantined',
        finished_at: params.scheduledFor,
        stats: qualityReport,
      })
      .where('id', '=', run.id)
      .execute();
    const publishedAt = params.captures
      .map((capture) => new Date(capture.verifiedAt).getTime())
      .reduce((max, value) => Math.max(max, value), params.scheduledFor.getTime());
    return {
      status: state === 'accepted' ? 'accepted' : 'quarantined',
      runId: run.id,
      interpretationId: interpretation.id,
      offersAccepted: complete ? offersAccepted : 0,
      offersReview,
      offersExcluded,
      issues,
      publishedAt: new Date(publishedAt),
    };
  });
}

async function publishPublication(
  db: Db,
  input: {
    scopeId: string;
    scheduledFor: Date;
    interpretationId: string;
    publishedAt: Date;
    correctionMode: boolean;
  },
): Promise<{ publicationId: string; supersededPublicationId: string | null }> {
  return db.transaction().execute(async (trx) => {
    await trx.selectFrom('scope').select('id').where('id', '=', input.scopeId).forUpdate().executeTakeFirstOrThrow();
    const interp = await trx
      .selectFrom('interpretation')
      .select(['id', 'state'])
      .where('id', '=', input.interpretationId)
      .executeTakeFirstOrThrow();
    if (interp.state !== 'accepted') {
      throw new Error(`interpretation ${interp.id} is ${interp.state}; not publishable`);
    }
    const active = await trx
      .selectFrom('publication')
      .select(['id', 'interpretation_id'])
      .where('scope_id', '=', input.scopeId)
      .where('scheduled_for', '=', input.scheduledFor)
      .where('superseded_at', 'is', null)
      .executeTakeFirst();
    let supersededPublicationId: string | null = null;
    if (active) {
      if (active.interpretation_id === interp.id) {
        return { publicationId: active.id, supersededPublicationId: null };
      }
      if (!input.correctionMode) {
        throw new Error('another active publication exists for this scope/slot; correction replay required');
      }
      supersededPublicationId = active.id;
      await trx
        .updateTable('publication')
        .set({ superseded_at: input.publishedAt, reason: `superseded by interpretation ${interp.id}` })
        .where('id', '=', active.id)
        .execute();
    }
    const inserted = await trx
      .insertInto('publication')
      .values({
        scope_id: input.scopeId,
        scheduled_for: input.scheduledFor,
        interpretation_id: interp.id,
        published_at: input.publishedAt,
        superseded_at: null,
        reason: input.correctionMode ? 'correction replay' : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { publicationId: inserted.id, supersededPublicationId };
  });
}

export async function ingestSourceSnapshot(db: Db, input: SnapshotIngestInput): Promise<SnapshotIngestResult> {
  const scheduledFor = new Date(input.scheduledFor);
  const adapterBuild = input.adapterBuild ?? `${input.adapter.key}@${input.adapter.version}`;
  const marketId = await ensureMarket(db, input.definition.market);
  const sourceId = await ensureSource(db, input.definition.source);
  const policyId = await ensurePolicy(db, sourceId, {
    version: input.definition.source.policyVersion,
    rights: input.definition.source.rights,
    trustClass: input.definition.source.trustClass,
    reviewedAt: input.scheduledFor,
  });
  const captureVerifiedTimes = input.captures
    .map((capture) => Date.parse(capture.verifiedAt))
    .filter((time) => !Number.isNaN(time));
  const earliestCaptureTime =
    captureVerifiedTimes.length > 0 ? Math.min(...captureVerifiedTimes) : scheduledFor.getTime();
  const scopeActiveFrom = new Date(Math.min(scheduledFor.getTime(), earliestCaptureTime));
  const scopeId = await ensureScope(db, sourceId, marketId, {
    locale: input.definition.scope.locale,
    channel: input.definition.scope.channel,
    assortment: input.definition.scope.assortment,
    boundaryVersion: input.definition.scope.boundaryVersion,
    activeFrom: scopeActiveFrom,
    activeUntil: null,
  });
  const scopeSpec: SourceScope = {
    sourceKey: input.definition.source.key,
    country: input.definition.market.country,
    region: input.definition.scope.region,
    locale: input.definition.scope.locale,
    channel: input.definition.scope.channel,
    assortment: input.definition.scope.assortment,
    boundaryVersion: input.definition.scope.boundaryVersion,
    timezone: input.definition.market.tz,
  };

  const digest = captureDigest(input.captures);
  const existingPublication = await db
    .selectFrom('publication')
    .innerJoin('interpretation', 'interpretation.id', 'publication.interpretation_id')
    .innerJoin('run', 'run.id', 'interpretation.run_id')
    .select(['publication.id as publicationId', 'interpretation.id as interpretationId', 'run.id as runId', 'run.manifest as manifest'])
    .where('publication.scope_id', '=', scopeId)
    .where('publication.scheduled_for', '=', scheduledFor)
    .where('publication.superseded_at', 'is', null)
    .executeTakeFirst();
  if (existingPublication) {
    const manifest = existingPublication.manifest as { captureDigest?: string; adapterBuild?: string; rulesVersion?: string; catalogVersion?: string } | null;
    if (
      manifest &&
      manifest.captureDigest === digest &&
      manifest.adapterBuild === adapterBuild &&
      manifest.rulesVersion === input.rulesVersion &&
      manifest.catalogVersion === input.catalogVersion
    ) {
      return {
        status: 'already_published',
        scopeId,
        scheduledFor: input.scheduledFor,
        runId: existingPublication.runId,
        interpretationId: existingPublication.interpretationId,
        publicationId: existingPublication.publicationId,
        offersAccepted: 0,
        offersReview: 0,
        offersExcluded: 0,
        issues: [],
      };
    }
    throw new Error('an active publication exists for this scope/slot with different captures/rules; use replay');
  }

  const liveEvidence = new Map<string, { sha256: string; storageKey: string; sizeBytes: string }>();
  const seenKeys = new Set<string>();
  for (const capture of input.captures) {
    if (seenKeys.has(capture.requestKey)) throw new Error(`duplicate capture requestKey: ${capture.requestKey}`);
    seenKeys.add(capture.requestKey);
    const saved = await saveEvidence(input.evidenceDir, capture.bytes);
    liveEvidence.set(capture.requestKey, saved);
  }
  const attempt = await nextAttempt(db, scopeId, scheduledFor);
  const result = await processInterpretation(db, {
    scopeId,
    sourceId,
    policyId,
    sourceKey: input.definition.source.key,
    marketCountry: input.definition.market.country,
    scopeSpec,
    scheduledFor,
    adapter: input.adapter,
    adapterBuild,
    rulesVersion: input.rulesVersion,
    catalogVersion: input.catalogVersion,
    expectedRequests: input.expectedRequests,
    captures: input.captures,
    liveEvidence,
    attempt,
    supersedesId: null,
    replay: false,
  });
  if (result.status !== 'accepted') {
    return {
      status: 'quarantined',
      scopeId,
      scheduledFor: input.scheduledFor,
      runId: result.runId,
      interpretationId: result.interpretationId,
      publicationId: null,
      offersAccepted: 0,
      offersReview: result.offersReview,
      offersExcluded: result.offersExcluded,
      issues: result.issues,
    };
  }
  const publication = await publishPublication(db, {
    scopeId,
    scheduledFor,
    interpretationId: result.interpretationId,
    publishedAt: result.publishedAt,
    correctionMode: false,
  });
  return {
    status: 'published',
    scopeId,
    scheduledFor: input.scheduledFor,
    runId: result.runId,
    interpretationId: result.interpretationId,
    publicationId: publication.publicationId,
    offersAccepted: result.offersAccepted,
    offersReview: result.offersReview,
    offersExcluded: result.offersExcluded,
    issues: result.issues,
  };
}

export interface ReplayInput {
  priorInterpretationId: string;
  adapter: Adapter;
  adapterBuild?: string;
  rulesVersion: string;
  catalogVersion: string;
  evidenceDir: string;
}

export async function replaySourceInterpretation(
  db: Db,
  input: ReplayInput,
): Promise<SnapshotIngestResult & { supersededPublicationId?: string | null }> {
  const prior = await db
    .selectFrom('interpretation')
    .innerJoin('run', 'run.id', 'interpretation.run_id')
    .innerJoin('scope', 'scope.id', 'interpretation.scope_id')
    .innerJoin('market', 'market.id', 'scope.market_id')
    .innerJoin('source', 'source.id', 'scope.source_id')
    .select([
      'interpretation.id',
      'interpretation.scope_id',
      'interpretation.scheduled_for',
      'interpretation.policy_id',
      'interpretation.adapter_build',
      'interpretation.rules_version',
      'interpretation.catalog_version',
      'run.id as runId',
      'run.manifest as manifest',
      'scope.locale',
      'scope.channel',
      'scope.assortment',
      'scope.boundary_version',
      'market.country',
      'market.id as marketId',
      'market.key as marketKey',
      'market.region as marketRegion',
      'market.display_name as marketDisplayName',
      'market.tz as marketTz',
      'source.id as sourceId',
      'source.key as sourceKey',
      'source.store_name as sourceStoreName',
      'source.homepage as sourceHomepage',
      'source.enabled as sourceEnabled',
    ])
    .where('interpretation.id', '=', input.priorInterpretationId)
    .executeTakeFirst();
  if (!prior) throw new Error(`prior interpretation not found: ${input.priorInterpretationId}`);
  const manifest = (prior.manifest ?? {}) as { expectedRequests?: RequestSpec[] };
  const expectedRequests = manifest.expectedRequests ?? [];
  if (expectedRequests.length === 0) {
    throw new Error('prior interpretation manifest has no expectedRequests; cannot replay');
  }
  const captureRows = await db
    .selectFrom('capture')
    .innerJoin('blob', 'blob.sha256', 'capture.body_hash')
    .select([
      'capture.id',
      'capture.request_key',
      'capture.redacted_url',
      'capture.fetched_at',
      'capture.verified_at',
      'capture.status',
      'capture.headers_safe',
      'capture.body_hash',
      'blob.storage_key',
    ])
    .where('capture.run_id', '=', prior.runId)
    .orderBy('capture.request_key')
    .execute();
  const captures: ExistingCaptureInput[] = [];
  for (const row of captureRows) {
    const headers = (row.headers_safe ?? {}) as { finalUrl?: string };
    const bytes = await readFile(path.join(input.evidenceDir, row.storage_key));
    const finalUrl = typeof headers.finalUrl === 'string' ? headers.finalUrl : row.redacted_url;
    captures.push({
      requestKey: row.request_key,
      url: row.redacted_url,
      finalUrl,
      status: Number(row.status),
      bytes,
      fetchedAt: new Date(row.fetched_at).toISOString(),
      verifiedAt: new Date(row.verified_at).toISOString(),
      existingCaptureId: row.id,
    });
  }
  const scheduledFor = new Date(prior.scheduled_for);
  const adapterBuild = input.adapterBuild ?? `${input.adapter.key}@${input.adapter.version}`;
  const attempt = await nextAttempt(db, prior.scope_id, scheduledFor);
  const result = await processInterpretation(db, {
    scopeId: prior.scope_id,
    sourceId: prior.sourceId,
    policyId: prior.policy_id,
    sourceKey: prior.sourceKey,
    marketCountry: prior.country,
    scopeSpec: {
      sourceKey: prior.sourceKey,
      country: prior.country,
      region: prior.marketRegion,
      locale: prior.locale,
      channel: prior.channel,
      assortment: prior.assortment,
      boundaryVersion: Number(prior.boundary_version),
      timezone: prior.marketTz,
    },
    scheduledFor,
    adapter: input.adapter,
    adapterBuild,
    rulesVersion: input.rulesVersion,
    catalogVersion: input.catalogVersion,
    expectedRequests,
    captures,
    liveEvidence: new Map(),
    attempt,
    supersedesId: prior.id,
    replay: true,
  });
  if (result.status !== 'accepted') {
    return {
      status: 'quarantined',
      scopeId: prior.scope_id,
      scheduledFor: scheduledFor.toISOString(),
      runId: result.runId,
      interpretationId: result.interpretationId,
      publicationId: null,
      offersAccepted: 0,
      offersReview: result.offersReview,
      offersExcluded: result.offersExcluded,
      issues: result.issues,
    };
  }
  const publication = await publishPublication(db, {
    scopeId: prior.scope_id,
    scheduledFor,
    interpretationId: result.interpretationId,
    publishedAt: result.publishedAt,
    correctionMode: true,
  });
  return {
    status: 'published',
    scopeId: prior.scope_id,
    scheduledFor: scheduledFor.toISOString(),
    runId: result.runId,
    interpretationId: result.interpretationId,
    publicationId: publication.publicationId,
    offersAccepted: result.offersAccepted,
    offersReview: result.offersReview,
    offersExcluded: result.offersExcluded,
    issues: result.issues,
    supersededPublicationId: publication.supersededPublicationId,
  };
}
