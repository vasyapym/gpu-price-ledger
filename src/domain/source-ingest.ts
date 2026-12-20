import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import type { Adapter, Issue, RequestSpec, SourceScope } from './adapter.js';
import { readVerifiedEvidence, saveEvidence } from './evidence.js';
import type { Tx } from './executor.js';
import { assertFixtureLedger } from './profile-guard.js';
import { ensureBlobTx } from './persistence.js';
import { publishTx } from './publication.js';
import { ensureMarket, ensurePolicy, ensureScope, ensureSource } from './registry.js';
import { stageInterpretationTx, type StageCaptureInput } from './interpretation.js';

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

export interface ReplayInput {
  priorInterpretationId: string;
  adapter: Adapter;
  adapterBuild?: string;
  rulesVersion: string;
  catalogVersion: string;
  evidenceDir: string;
}

export interface ReplayResult extends SnapshotIngestResult {
  supersededPublicationId?: string | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function captureDigest(captures: ReadonlyArray<{ requestKey: string; bytes: Uint8Array }>): string {
  const manifest = captures
    .map((capture) => `${capture.requestKey}:${sha256Hex(Buffer.from(capture.bytes).toString('base64'))}`)
    .sort();
  return sha256Hex(manifest.join('\n'));
}

function sourceScopeSpec(input: {
  definition: SourceDefinition;
}): SourceScope {
  return {
    sourceKey: input.definition.source.key,
    country: input.definition.market.country,
    region: input.definition.scope.region,
    locale: input.definition.scope.locale,
    channel: input.definition.scope.channel,
    assortment: input.definition.scope.assortment,
    boundaryVersion: input.definition.scope.boundaryVersion,
    timezone: input.definition.market.tz,
  };
}

async function persistFixtureCaptures(
  trx: Tx,
  runId: string,
  inputs: ReadonlyArray<SnapshotCaptureInput>,
  savedByKey: Map<string, { sha256: string; storageKey: string; sizeBytes: string }>,
): Promise<StageCaptureInput[]> {
  const persisted: StageCaptureInput[] = [];
  for (const capture of inputs) {
    const saved = savedByKey.get(capture.requestKey);
    if (!saved) throw new Error(`missing saved evidence for ${capture.requestKey}`);
    await ensureBlobTx(trx, saved, new Date());
    const inserted = await trx
      .insertInto('capture')
      .values({
        run_id: runId,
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
    persisted.push({
      captureId: inserted.id,
      requestKey: capture.requestKey,
      url: capture.url,
      finalUrl: capture.finalUrl,
      status: capture.status,
      bytes: capture.bytes,
      fetchedAt: capture.fetchedAt,
      verifiedAt: capture.verifiedAt,
      bodyHash: saved.sha256,
    });
  }
  return persisted;
}

export async function ingestSourceSnapshot(db: Db, input: SnapshotIngestInput): Promise<SnapshotIngestResult> {
  await assertFixtureLedger(db);
  const scheduledFor = new Date(input.scheduledFor);
  const adapterBuild = input.adapterBuild ?? `${input.adapter.key}@${input.adapter.version}`;
  const digest = captureDigest(input.captures);
  const seenKeys = new Set<string>();
  for (const capture of input.captures) {
    if (seenKeys.has(capture.requestKey)) throw new Error(`duplicate capture requestKey: ${capture.requestKey}`);
    seenKeys.add(capture.requestKey);
  }

  const setup = await db.transaction().execute(async (trx) => {
    const marketId = await ensureMarket(trx, input.definition.market);
    const sourceId = await ensureSource(trx, input.definition.source);
    const policyId = await ensurePolicy(trx, sourceId, {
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
    const scopeId = await ensureScope(trx, sourceId, marketId, {
      locale: input.definition.scope.locale,
      channel: input.definition.scope.channel,
      assortment: input.definition.scope.assortment,
      boundaryVersion: input.definition.scope.boundaryVersion,
      activeFrom: scopeActiveFrom,
      activeUntil: null,
    });
    const existingPublication = await trx
      .selectFrom('publication as p')
      .innerJoin('interpretation as i', 'i.id', 'p.interpretation_id')
      .innerJoin('run as r', 'r.id', 'i.run_id')
      .select([
        'p.id as publicationId',
        'i.id as interpretationId',
        'r.id as runId',
        'r.manifest as manifest',
        'i.adapter_build as adapterBuild',
        'i.rules_version as rulesVersion',
        'i.catalog_version as catalogVersion',
      ])
      .where('p.scope_id', '=', scopeId)
      .where('p.scheduled_for', '=', scheduledFor)
      .where('p.superseded_at', 'is', null)
      .executeTakeFirst();
    if (existingPublication) {
      const manifest = existingPublication.manifest as { captureDigest?: string } | null;
      if (
        manifest &&
        manifest.captureDigest === digest &&
        existingPublication.adapterBuild === adapterBuild &&
        existingPublication.rulesVersion === input.rulesVersion &&
        existingPublication.catalogVersion === input.catalogVersion
      ) {
        return {
          already: {
            status: 'already_published' as const,
            scopeId,
            scheduledFor: input.scheduledFor,
            runId: existingPublication.runId,
            interpretationId: existingPublication.interpretationId,
            publicationId: existingPublication.publicationId,
            offersAccepted: 0,
            offersReview: 0,
            offersExcluded: 0,
            issues: [] as Issue[],
          },
          sourceId,
          policyId,
          scopeId,
          existing: true,
        };
      }
      throw new Error('an active publication exists for this scope/slot with different captures/rules; use replay');
    }
    return { already: null, sourceId, policyId, scopeId, existing: false };
  });
  if (setup.already) return setup.already;

  const savedByKey = new Map<string, { sha256: string; storageKey: string; sizeBytes: string }>();
  for (const capture of input.captures) {
    const saved = await saveEvidence(input.evidenceDir, capture.bytes);
    savedByKey.set(capture.requestKey, saved);
  }
  const scopeSpec = sourceScopeSpec(input);

  const txResult = await db.transaction().execute(async (trx) => {
    const attemptRow = await trx
      .selectFrom('run')
      .select(['attempt'])
      .where('scope_id', '=', setup.scopeId)
      .where('scheduled_for', '=', scheduledFor)
      .orderBy('attempt', 'desc')
      .executeTakeFirst();
    const attempt = Number(attemptRow?.attempt ?? 0) + 1;
    const run = await trx
      .insertInto('run')
      .values({
        scope_id: setup.scopeId,
        scheduled_for: scheduledFor,
        attempt,
        policy_id: setup.policyId,
        status: 'running',
        started_at: new Date(),
        finished_at: null,
        manifest: {
          adapterBuild,
          rulesVersion: input.rulesVersion,
          catalogVersion: input.catalogVersion,
          expectedRequests: input.expectedRequests,
          captureDigest: digest,
          replay: false,
        },
        stats: {},
        acquisition_origin: 'fixture',
        enrollment_id: null,
        local_date: null,
        acquisition_completed_at: null,
        reason_code: null,
        retryable: false,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const captures = await persistFixtureCaptures(trx, run.id, input.captures, savedByKey);
    const staged = await stageInterpretationTx(trx, {
      runId: run.id,
      scopeId: setup.scopeId,
      sourceId: setup.sourceId,
      sourceKey: input.definition.source.key,
      policyId: setup.policyId,
      scheduledFor,
      adapter: input.adapter,
      adapterBuild,
      rulesVersion: input.rulesVersion,
      catalogVersion: input.catalogVersion,
      expectedRequests: input.expectedRequests,
      requiredRequests: null,
      daily: false,
      marketCountry: input.definition.market.country,
      marketRegion: input.definition.scope.region,
      marketKey: input.definition.market.key,
      scopeSpec,
      captures,
      priorInterpretationId: null,
      purpose: 'initial',
      createdAt: new Date(),
    });
    let publicationId: string | null = null;
    if (staged.state === 'accepted') {
      const publication = await publishTx(
        trx,
        {
          interpretationId: staged.interpretationId,
          scopeId: setup.scopeId,
          scheduledFor,
          mode: { kind: 'initial' },
        },
        new Date(),
      );
      publicationId = publication.publicationId;
    }
    await trx
      .updateTable('run')
      .set({
        status: staged.state === 'accepted' ? 'completed' : 'quarantined',
        finished_at: new Date(),
        stats: staged.qualityReport,
      })
      .where('id', '=', run.id)
      .where('status', '=', 'running')
      .executeTakeFirstOrThrow();
    return { runId: run.id, staged, publicationId };
  });

  if (txResult.staged.state !== 'accepted') {
    return {
      status: 'quarantined',
      scopeId: setup.scopeId,
      scheduledFor: input.scheduledFor,
      runId: txResult.runId,
      interpretationId: txResult.staged.interpretationId,
      publicationId: null,
      offersAccepted: 0,
      offersReview: txResult.staged.offersReview,
      offersExcluded: txResult.staged.offersExcluded,
      issues: txResult.staged.issues,
    };
  }
  return {
    status: 'published',
    scopeId: setup.scopeId,
    scheduledFor: input.scheduledFor,
    runId: txResult.runId,
    interpretationId: txResult.staged.interpretationId,
    publicationId: txResult.publicationId,
    offersAccepted: txResult.staged.offersAccepted,
    offersReview: txResult.staged.offersReview,
    offersExcluded: txResult.staged.offersExcluded,
    issues: txResult.staged.issues,
  };
}

export async function replaySourceInterpretation(
  db: Db,
  input: ReplayInput,
): Promise<ReplayResult> {
  await assertFixtureLedger(db);
  const prior = await db
    .selectFrom('interpretation')
    .innerJoin('run', 'run.id', 'interpretation.run_id')
    .innerJoin('scope', 'scope.id', 'interpretation.scope_id')
    .innerJoin('market', 'market.id', 'scope.market_id')
    .innerJoin('source', 'source.id', 'scope.source_id')
    .select([
      'interpretation.id',
      'interpretation.state',
      'interpretation.scope_id',
      'interpretation.scheduled_for',
      'interpretation.policy_id',
      'interpretation.adapter_build',
      'interpretation.rules_version',
      'interpretation.catalog_version',
      'interpretation.supersedes_id',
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
      'blob.size_bytes',
    ])
    .where('capture.run_id', '=', prior.runId)
    .orderBy('capture.request_key')
    .execute();
  const captures: StageCaptureInput[] = [];
  for (const row of captureRows) {
    const headers = (row.headers_safe ?? {}) as { finalUrl?: string };
    const finalUrl = typeof headers.finalUrl === 'string' ? headers.finalUrl : row.redacted_url;
    if (!row.body_hash) throw new Error('EVIDENCE_CORRUPT: capture has no body hash');
    const bytes = await readVerifiedEvidence(
      input.evidenceDir,
      row.storage_key,
      row.body_hash,
      String(row.size_bytes),
    );
    captures.push({
      captureId: row.id,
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
  const scheduledFor = new Date(prior.scheduled_for);
  const adapterBuild = input.adapterBuild ?? `${input.adapter.key}@${input.adapter.version}`;
  const scopeSpec: SourceScope = {
    sourceKey: prior.sourceKey,
    country: prior.country,
    region: prior.marketRegion,
    locale: prior.locale,
    channel: prior.channel,
    assortment: prior.assortment,
    boundaryVersion: Number(prior.boundary_version),
    timezone: prior.marketTz,
  };

  const result = await db.transaction().execute(async (trx) => {
    const active = await trx
      .selectFrom('publication')
      .select(['id', 'interpretation_id'])
      .where('scope_id', '=', prior.scope_id)
      .where('scheduled_for', '=', scheduledFor)
      .where('superseded_at', 'is', null)
      .executeTakeFirst();
    const staged = await stageInterpretationTx(trx, {
      runId: prior.runId,
      scopeId: prior.scope_id,
      sourceId: prior.sourceId,
      sourceKey: prior.sourceKey,
      policyId: prior.policy_id,
      scheduledFor,
      adapter: input.adapter,
      adapterBuild,
      rulesVersion: input.rulesVersion,
      catalogVersion: input.catalogVersion,
      expectedRequests,
      requiredRequests: null,
      daily: false,
      marketCountry: prior.country,
      marketRegion: prior.marketRegion,
      marketKey: prior.marketKey,
      scopeSpec,
      captures,
      priorInterpretationId: prior.id,
      purpose: 'correction',
      createdAt: new Date(),
    });
    let publication: { publicationId: string; supersededPublicationId: string | null } | null = null;
    if (staged.state === 'accepted') {
      publication = await publishTx(
        trx,
        {
          interpretationId: staged.interpretationId,
          scopeId: prior.scope_id,
          scheduledFor,
          mode: active
            ? {
                kind: 'correction',
                priorInterpretationId: prior.id,
                expectedPublicationId: active.id,
                actor: 'fixture-replay',
                reason: 'fixture correction replay',
              }
            : {
                kind: 'replay_initial',
                priorInterpretationId: prior.id,
                actor: 'fixture-replay',
                reason: 'fixture replay',
                expectedPublicationId: null,
              },
        },
        new Date(),
      );
    }
    return { staged, publication };
  });

  if (result.staged.state !== 'accepted' || !result.publication) {
    return {
      status: 'quarantined',
      scopeId: prior.scope_id,
      scheduledFor: scheduledFor.toISOString(),
      runId: prior.runId,
      interpretationId: result.staged.interpretationId,
      publicationId: null,
      offersAccepted: 0,
      offersReview: result.staged.offersReview,
      offersExcluded: result.staged.offersExcluded,
      issues: result.staged.issues,
    };
  }
  return {
    status: 'published',
    scopeId: prior.scope_id,
    scheduledFor: scheduledFor.toISOString(),
    runId: prior.runId,
    interpretationId: result.staged.interpretationId,
    publicationId: result.publication.publicationId,
    offersAccepted: result.staged.offersAccepted,
    offersReview: result.staged.offersReview,
    offersExcluded: result.staged.offersExcluded,
    issues: result.staged.issues,
    supersededPublicationId: result.publication.supersededPublicationId,
  };
}
