import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { sql, type Transaction } from 'kysely';
import type { Database, Db } from '../../src/db.js';
import type { DailyContext } from '../../src/domain/daily-clock.js';
import { recoverStaleDailyAttempts, type RecoveredRunSummary } from '../../src/domain/daily-collect.js';
import { DailyError } from '../../src/domain/errors.js';
import { EVIDENCE_MANIFEST_NAME, verifyLiveEvidenceRoot } from '../../src/domain/live-evidence.js';
import { getLedgerIdentity, createInitialDatabaseProfileGuard, type LedgerIdentity } from '../../src/domain/profile-guard.js';
import {
  buildReviewedConfigFromRaw,
  DEFAULT_REVIEWED_MARKET_KEY,
  resolveReviewedDeploymentSelector,
  reviewedDescriptorForDeployment,
  readDeploymentCatalog,
  reviewedDescriptorForMarket,
  type ReviewedConfig,
  type ReviewedSourceKey,
} from '../../src/domain/reviewed-config.js';
import type { MarketConfig } from '../../src/domain/market-config.js';
import { SessionError, type WriterSession } from '../../src/domain/writer-session.js';
import {
  buildPgEnvironment,
  connectionToUrl,
  isLoopbackHost,
  RecoveryError,
  runPgTool,
  withTemporaryPgPass,
  type ParsedPostgresConnection,
} from './pg-tools.js';

export type LedgerBackupConfig = ReviewedConfig | MarketConfig;

export type BackupProfile = 'live' | 'simulation';
export type BodyStatus = 'backed_up' | 'expired' | 'excluded' | 'missing' | 'corrupt';
export type RefPermission = 'permitted' | 'expired' | 'excluded';

export interface ReviewedConfigSnapshot {
  config: ReviewedConfig;
  watchlistRaw: Buffer;
  catalogRaw: Buffer;
  watchlistSha256: string;
  catalogSha256: string;
}

export interface EvidenceReference {
  kind: 'capture' | 'dispatch';
  id: string;
  runId: string;
  sourceKey: string;
  policyId: string | null;
  capturedAt: string;
  classification:
    | 'ordinary'
    | 'failed_diagnostic'
    | 'retained_capture_link'
    | 'diagnostic_fingerprint';
  permission: RefPermission;
  permittedUntil: string | null;
  reason: string | null;
}

export interface EvidenceInventoryEntry {
  sha256: string;
  storageKey: string | null;
  sizeBytes: string | null;
  blobRetainUntil: string | null;
  refs: EvidenceReference[];
  status: BodyStatus;
  archivedBytes: string;
  verifiedSha256: string | null;
  reason: string | null;
}

export interface EvidenceInventoryCounts {
  rawHashCaptureCount: number;
  captureReferenceCount: number;
  dispatchHashReferenceCount: number;
  bodylessCaptureCount: number;
  bodylessOutcomeCount: number;
  diagnosticFingerprints: number;
  requiredRetainedReferences: number;
  distinctRequiredHashes: number;
  expiredReferences: number;
  excludedReferences: number;
  unresolvedAuthorization: number;
  unreferencedBlobCount: number;
  unreferencedPhysicalFileCount: number;
}

export interface EvidenceInventory {
  entries: EvidenceInventoryEntry[];
  counts: EvidenceInventoryCounts;
}

export interface EvidenceSummary {
  statuses: Record<BodyStatus, number>;
  permittedEvidenceComplete: boolean;
  allReferencedBodiesBackedUp: boolean;
  evidenceState: 'complete' | 'policy_limited' | 'partial';
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function emptyStatuses(): Record<BodyStatus, number> {
  return { backed_up: 0, expired: 0, excluded: 0, missing: 0, corrupt: 0 };
}

export async function loadReviewedConfigSnapshot(
  rootDir = path.resolve('.'),
  options: { marketKey?: string; deploymentKey?: string } = {},
): Promise<ReviewedConfigSnapshot> {
  const marketKey = options.marketKey ?? DEFAULT_REVIEWED_MARKET_KEY;
  const descriptor =
    options.deploymentKey !== undefined
      ? options.marketKey === undefined
        ? reviewedDescriptorForDeployment(options.deploymentKey)
        : resolveReviewedDeploymentSelector({
            market: options.marketKey,
            deployment: options.deploymentKey,
          }).descriptor
      : reviewedDescriptorForMarket(marketKey);
  const watchlistRaw = await readFile(path.join(rootDir, descriptor.watchlistPath));
  const catalog = await readDeploymentCatalog(descriptor, rootDir);
  // The deployment's reviewed subset: stable when the shared catalog grows.
  const catalogRaw = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  const config = buildReviewedConfigFromRaw(
    JSON.parse(watchlistRaw.toString('utf8')) as unknown,
    catalog,
    {
      marketKey: descriptor.marketKey,
      ...(options.deploymentKey !== undefined
        ? { deploymentKey: options.deploymentKey }
        : {}),
    },
  );
  return {
    config,
    watchlistRaw,
    catalogRaw,
    watchlistSha256: sha256Bytes(watchlistRaw),
    catalogSha256: sha256Bytes(catalogRaw),
  };
}

export interface ReconciledCheckpointPreparation {
  identity: LedgerIdentity;
  evaluationTime: Date;
  clockMode: 'database' | 'simulation';
  recovered: RecoveredRunSummary[];
  reconciledAttempts: number;
  newOriginStops: number;
  storeId: string | null;
}

type Executor = Db | Transaction<Database>;

async function assertReviewedDatabaseProjection(db: Executor, config: LedgerBackupConfig): Promise<void> {
  const market = await db
    .selectFrom('market')
    .select(['id', 'key', 'country', 'region', 'display_name', 'tz'])
    .where('key', '=', config.market.key)
    .executeTakeFirst();
  if (
    !market ||
    market.country !== config.market.country ||
    market.region !== config.market.region ||
    market.display_name !== config.market.displayName ||
    market.tz !== config.market.tz
  ) {
    throw new DailyError('CONFIG_DRIFT', 'provisioned market differs from reviewed config');
  }
  const sources = await db.selectFrom('source').select(['id', 'key', 'store_name', 'homepage']).orderBy('key').execute();
  const expectedKeys = Object.keys(config.sources).sort();
  if (sources.map((row) => row.key).join(',') !== expectedKeys.join(',')) {
    throw new DailyError('CONFIG_DRIFT', 'provisioned source set differs from reviewed config');
  }
  for (const key of Object.keys(config.sources) as ReviewedSourceKey[]) {
    const expected = config.sources[key]!;
    const source = sources.find((row) => row.key === key);
    if (!source || source.store_name !== expected.storeName || source.homepage !== expected.homepage) {
      throw new DailyError('CONFIG_DRIFT', `provisioned source differs from reviewed config: ${key}`);
    }
    const policy = await db
      .selectFrom('source_policy')
      .select(['rights', 'trust_class'])
      .where('source_id', '=', source.id)
      .where('version', '=', expected.policyVersion)
      .executeTakeFirst();
    if (!policy || policy.rights !== expected.rights || policy.trust_class !== expected.trustClass) {
      throw new DailyError('CONFIG_DRIFT', `provisioned source policy differs from reviewed config: ${key}`);
    }
    const scope = await db
      .selectFrom('scope')
      .select('id')
      .where('source_id', '=', source.id)
      .where('market_id', '=', market.id)
      .where('locale', '=', expected.locale)
      .where('channel', '=', expected.channel)
      .where('assortment', '=', expected.assortment)
      .where('boundary_version', '=', expected.boundaryVersion)
      .executeTakeFirst();
    if (!scope) throw new DailyError('CONFIG_DRIFT', `provisioned scope missing for ${key}`);
  }
}

async function assertEnrollmentAndManifestPins(
  db: Executor,
  ctx: DailyContext,
): Promise<void> {
  const enrollments = await db
    .selectFrom('daily_enrollment')
    .innerJoin('scope', 'scope.id', 'daily_enrollment.scope_id')
    .innerJoin('source', 'source.id', 'scope.source_id')
    .select([
      'daily_enrollment.id',
      'source.key as sourceKey',
      'daily_enrollment.boundary_digest',
      'daily_enrollment.adapter_build',
      'daily_enrollment.rules_version',
      'daily_enrollment.catalog_version',
    ])
    .execute();
  for (const enrollment of enrollments) {
    const sourceKey = enrollment.sourceKey as ReviewedSourceKey;
    if (!ctx.config.sources[sourceKey]) {
      throw new DailyError('CONFIG_DRIFT', 'enrollment references unreviewed source');
    }
    const boundary = ctx.config.boundary(sourceKey).boundary;
    if (
      enrollment.boundary_digest !== ctx.config.boundary(sourceKey).boundaryDigest ||
      enrollment.adapter_build !== boundary.adapterBuild ||
      enrollment.rules_version !== boundary.rulesVersion ||
      enrollment.catalog_version !== boundary.catalogVersion
    ) {
      throw new DailyError('CONFIG_DRIFT', 'enrollment pins differ from reviewed config');
    }
  }
  const origin = ctx.profile === 'live' ? 'live_http' : 'simulation';
  const badManifests = await sql<{ count: string }>`
    select count(*)::text as count
    from run r join daily_enrollment e on e.id = r.enrollment_id
    where r.acquisition_origin = ${origin}
      and (r.manifest->>'boundaryDigest' is distinct from e.boundary_digest
        or r.manifest->>'adapterBuild' is distinct from e.adapter_build
        or r.manifest->>'rulesVersion' is distinct from e.rules_version
        or r.manifest->>'catalogVersion' is distinct from e.catalog_version)
  `.execute(db);
  if (BigInt(badManifests.rows[0]?.count ?? '0') > 0n) {
    throw new DailyError('CONFIG_DRIFT', 'attempt manifest differs from pinned enrollment');
  }
}

function attachReconciliation(error: unknown, reconciledAttempts: number, newOriginStops: number): void {
  if (!error || typeof error !== 'object') return;
  try {
    (error as { reconciledAttempts?: number }).reconciledAttempts = reconciledAttempts;
    (error as { newOriginStops?: number }).newOriginStops = newOriginStops;
  } catch {
    // ignore frozen error objects
  }
}

export async function prepareCheckpoint(
  session: WriterSession,
  ctx: DailyContext,
): Promise<ReconciledCheckpointPreparation> {
  let recovered: RecoveredRunSummary[] | null = null;
  try {
    const identity = await getLedgerIdentity(session.db);
    if (identity.profile !== ctx.profile) {
      throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected '${ctx.profile}'`);
    }
    if (identity.ledgerId !== session.ledgerId) {
      throw new DailyError('STORE_IDENTITY_MISMATCH', 'writer ledger identity mismatch');
    }
    if (!identity.provisionDigest || identity.provisionDigest !== ctx.config.provisionDigest) {
      throw new DailyError('CONFIG_DRIFT', 'ledger provision digest differs from reviewed config');
    }
    await assertReviewedDatabaseProjection(session.db, ctx.config);
    await assertEnrollmentAndManifestPins(session.db, ctx);
    let storeId: string | null = null;
    if (ctx.profile === 'live') {
      if (!ctx.evidenceDir) throw new DailyError('EVIDENCE_DIR_REQUIRED', 'explicit GPU_LEDGER_EVIDENCE_DIR is required');
      try {
        await createInitialDatabaseProfileGuard(ctx.config).assertOperationalDatabase(session.db);
      } catch {
        throw new DailyError('CONFIG_DRIFT', 'live ledger projection differs from reviewed config');
      }
      const verified = await verifyLiveEvidenceRoot(session, ctx, {
        probe: false,
        requireReferencedBody: false,
      });
      storeId = verified.manifest.storeId;
    }

    recovered = await recoverStaleDailyAttempts(session, ctx);
    const newOriginStops = recovered.reduce((sum, item) => sum + item.blockedOrigins.length, 0);
    const origin = ctx.profile === 'live' ? 'live_http' : 'simulation';
    const running = await sql<{ count: string }>`
      select count(*)::text as count from run
      where acquisition_origin = ${origin} and status = 'running'
    `.execute(session.db);
    if (BigInt(running.rows[0]?.count ?? '0') > 0n) {
      throw new DailyError('ATTEMPTS_UNRESOLVED', 'running attempt remains after stale-attempt reconciliation');
    }
    const evaluationTime = await ctx.clock.wall();
    return {
      identity,
      evaluationTime,
      clockMode: ctx.profile === 'simulation' ? 'simulation' : 'database',
      recovered,
      reconciledAttempts: recovered.length,
      newOriginStops,
      storeId,
    };
  } catch (error) {
    if (recovered !== null) {
      const newOriginStops = recovered.reduce((sum, item) => sum + item.blockedOrigins.length, 0);
      attachReconciliation(error, recovered.length, newOriginStops);
    }
    throw error;
  }
}

interface BlobRow {
  sha256: string;
  storage_key: string;
  size_bytes: string;
  retain_until: Date | null;
}

function reviewedPolicyMatches(
  config: LedgerBackupConfig,
  sourceKey: string,
  policy: { version: number; rights: string; trust_class: string } | null,
): { ok: boolean; reason: string | null } {
  if (!Object.hasOwn(config.sources, sourceKey)) {
    return { ok: false, reason: 'SOURCE_NOT_REVIEWED' };
  }
  const expected = config.sources[sourceKey as ReviewedSourceKey]!;
  if (
    !policy ||
    Number(policy.version) !== expected.policyVersion ||
    policy.rights !== expected.rights ||
    policy.trust_class !== expected.trustClass
  ) {
    return { ok: false, reason: 'POLICY_NOT_REVIEWED' };
  }
  return { ok: true, reason: null };
}

const UNRESOLVED_AUTHORIZATION_REASONS = new Set([
  'POLICY_NOT_REVIEWED',
  'SOURCE_NOT_REVIEWED',
  'INVALID_RETENTION_METADATA',
]);

function referencePermission(input: {
  config: LedgerBackupConfig;
  evaluationTime: Date;
  sourceKey: string;
  policy: { version: number; rights: string; trust_class: string } | null;
  classification: 'ordinary' | 'failed_diagnostic';
  capturedAt: Date;
  retainUntil: Date | null;
}): { permission: RefPermission; permittedUntil: string | null; reason: string | null } {
  const policyCheck = reviewedPolicyMatches(input.config, input.sourceKey, input.policy);
  if (!policyCheck.ok) {
    return { permission: 'excluded', permittedUntil: null, reason: policyCheck.reason };
  }
  const days = input.classification === 'failed_diagnostic' ? 7 : 30;
  const ceilingMs = input.capturedAt.getTime() + days * 24 * 60 * 60 * 1000;
  const retainMs = input.retainUntil ? input.retainUntil.getTime() : null;
  const deadlineMs = retainMs !== null ? Math.min(ceilingMs, retainMs) : ceilingMs;
  if (!Number.isFinite(deadlineMs)) {
    return { permission: 'excluded', permittedUntil: null, reason: 'INVALID_RETENTION_METADATA' };
  }
  const permittedUntil = new Date(deadlineMs).toISOString();
  if (input.evaluationTime.getTime() >= deadlineMs) {
    const reason =
      retainMs !== null && retainMs < ceilingMs
        ? 'BLOB_RETAIN_UNTIL_REACHED'
        : input.classification === 'failed_diagnostic'
          ? 'DIAGNOSTIC_RETENTION_EXPIRED'
          : 'RETENTION_EXPIRED';
    return { permission: 'expired', permittedUntil, reason };
  }
  return { permission: 'permitted', permittedUntil, reason: null };
}

function reevaluateReference(
  ref: EvidenceReference,
  evaluationTime: Date,
  options: {
    policyCheck?: { ok: boolean; reason: string | null };
    freshRetainUntil?: Date | null;
  } = {},
): EvidenceReference {
  if (ref.classification === 'diagnostic_fingerprint') {
    return {
      ...ref,
      permission: 'excluded',
      permittedUntil: null,
      reason: 'DISPATCH_FINGERPRINT_NOT_RETAINED',
    };
  }
  if (ref.permission === 'excluded') return ref;
  if (options.policyCheck && !options.policyCheck.ok) {
    return {
      ...ref,
      permission: 'excluded',
      permittedUntil: null,
      reason: options.policyCheck.reason,
    };
  }
  if (!ref.permittedUntil) return ref;
  const originalDeadlineMs = Date.parse(ref.permittedUntil);
  if (!Number.isFinite(originalDeadlineMs)) {
    return {
      ...ref,
      permission: 'excluded',
      permittedUntil: null,
      reason: 'INVALID_RETENTION_METADATA',
    };
  }
  let deadlineMs = originalDeadlineMs;
  let freshRetainMs: number | null = null;
  if (options.freshRetainUntil) {
    freshRetainMs = options.freshRetainUntil.getTime();
    if (Number.isFinite(freshRetainMs)) deadlineMs = Math.min(deadlineMs, freshRetainMs);
  }
  const permittedUntil = new Date(deadlineMs).toISOString();
  if (evaluationTime.getTime() >= deadlineMs) {
    const originalReason = ref.permission === 'expired' ? ref.reason : null;
    const reason =
      freshRetainMs !== null && freshRetainMs < originalDeadlineMs
        ? 'BLOB_RETAIN_UNTIL_REACHED'
        : originalReason ??
          (ref.classification === 'failed_diagnostic'
            ? 'DIAGNOSTIC_RETENTION_EXPIRED'
            : 'RETENTION_EXPIRED');
    return { ...ref, permission: 'expired', permittedUntil, reason };
  }
  return {
    ...ref,
    permission: 'permitted',
    permittedUntil,
    reason: ref.permission === 'permitted' ? ref.reason : null,
  };
}

export function entryHasPermittedReferenceAt(
  refs: readonly EvidenceReference[],
  evaluationTime: Date,
): boolean {
  return refs.some((ref) => reevaluateReference(ref, evaluationTime).permission === 'permitted');
}

function recountInventory(entries: EvidenceInventoryEntry[], base: EvidenceInventoryCounts): EvidenceInventoryCounts {
  let captureReferenceCount = 0;
  let dispatchHashReferenceCount = 0;
  let diagnosticFingerprints = 0;
  let requiredRetainedReferences = 0;
  let distinctRequiredHashes = 0;
  let expiredReferences = 0;
  let excludedReferences = 0;
  let unresolvedAuthorization = 0;
  for (const entry of entries) {
    if (entry.refs.some((ref) => ref.permission === 'permitted')) distinctRequiredHashes += 1;
    for (const ref of entry.refs) {
      if (ref.kind === 'capture') {
        captureReferenceCount += 1;
        if (ref.reason !== null && UNRESOLVED_AUTHORIZATION_REASONS.has(ref.reason)) {
          unresolvedAuthorization += 1;
        }
      } else {
        dispatchHashReferenceCount += 1;
      }
      if (ref.classification === 'diagnostic_fingerprint') diagnosticFingerprints += 1;
      if (ref.permission === 'permitted') requiredRetainedReferences += 1;
      else if (ref.permission === 'expired') expiredReferences += 1;
      else excludedReferences += 1;
    }
  }
  return {
    rawHashCaptureCount: captureReferenceCount,
    captureReferenceCount,
    dispatchHashReferenceCount,
    bodylessCaptureCount: base.bodylessCaptureCount,
    bodylessOutcomeCount: base.bodylessOutcomeCount,
    diagnosticFingerprints,
    requiredRetainedReferences,
    distinctRequiredHashes,
    expiredReferences,
    excludedReferences,
    unresolvedAuthorization,
    unreferencedBlobCount: base.unreferencedBlobCount,
    unreferencedPhysicalFileCount: base.unreferencedPhysicalFileCount,
  };
}

export async function recheckEvidenceInventory(
  db: Executor,
  ctx: DailyContext,
  inventory: EvidenceInventory,
  evaluationTime: Date,
): Promise<EvidenceInventory> {
  const blobsResult = await sql<{ sha256: string; retain_until: Date | null }>`
    select sha256, retain_until from blob order by sha256
  `.execute(db);
  const retainByHash = new Map(blobsResult.rows.map((row) => [row.sha256, row.retain_until]));
  const policiesResult = await sql<{
    id: string;
    version: number;
    rights: string;
    trust_class: string;
  }>`
    select p.id::text as id, p.version, p.rights, p.trust_class from source_policy p order by p.id
  `.execute(db);
  const policiesById = new Map(
    policiesResult.rows.map((row) => [
      row.id,
      { version: row.version, rights: row.rights, trust_class: row.trust_class },
    ]),
  );
  const entries: EvidenceInventoryEntry[] = [];
  for (const entry of inventory.entries) {
    const refs = entry.refs.map((ref) => {
      const freshPolicy = ref.policyId !== null ? policiesById.get(ref.policyId) ?? null : null;
      return reevaluateReference(ref, evaluationTime, {
        policyCheck: reviewedPolicyMatches(ctx.config, ref.sourceKey, freshPolicy),
        freshRetainUntil: retainByHash.get(entry.sha256) ?? null,
      });
    });
    const permittedRefs = refs.filter((ref) => ref.permission === 'permitted');
    if (permittedRefs.length === 0) {
      const allExpired = refs.length > 0 && refs.every((ref) => ref.permission === 'expired');
      const excluded = refs.find((ref) => ref.permission === 'excluded');
      entries.push({
        ...entry,
        refs,
        status: allExpired ? 'expired' : 'excluded',
        reason: allExpired ? 'RETENTION_EXPIRED' : excluded?.reason ?? 'POLICY_EXCLUDED',
        archivedBytes: '0',
        verifiedSha256: null,
      });
    } else {
      entries.push({ ...entry, refs });
    }
  }
  return {
    entries,
    counts: recountInventory(entries, inventory.counts),
  };
}

async function hashRegularFile(filePath: string): Promise<{ sha256: string; sizeBytes: string }> {
  let before;
  try {
    before = await lstat(filePath);
  } catch {
    throw new Error('EVIDENCE_MISSING');
  }
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('EVIDENCE_CORRUPT');
  let handle;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    handle = await open(filePath, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') throw new Error('EVIDENCE_MISSING');
    if (code === 'ELOOP') throw new Error('EVIDENCE_CORRUPT');
    throw new Error('EVIDENCE_CORRUPT');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('EVIDENCE_CORRUPT');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0n;
    for (;;) {
      const read = await handle.read(buffer, 0, buffer.length, null);
      if (read.bytesRead === 0) break;
      total += BigInt(read.bytesRead);
      hash.update(buffer.subarray(0, read.bytesRead));
    }
    return { sha256: hash.digest('hex'), sizeBytes: total.toString() };
  } finally {
    await handle.close().catch(() => {});
  }
}

function classifyProblem(error: unknown): { status: 'missing' | 'corrupt'; reason: string } {
  const message = error instanceof Error ? error.message : '';
  if (message === 'EVIDENCE_MISSING') return { status: 'missing', reason: 'BODY_FILE_MISSING' };
  return { status: 'corrupt', reason: 'BODY_UNREADABLE' };
}

export async function inspectEvidenceInventory(
  db: Executor,
  ctx: DailyContext,
  evaluationTime: Date,
  evidenceRoot: string,
): Promise<EvidenceInventory> {
  const config = ctx.config;
  const blobsResult = await sql<BlobRow>`
    select sha256, storage_key, size_bytes::text as size_bytes, retain_until
    from blob order by sha256
  `.execute(db);
  const blobByHash = new Map(blobsResult.rows.map((row) => [row.sha256, row]));

  const captureRows = await sql<{
    capture_id: string;
    run_id: string;
    source_key: string;
    policy_id: string | null;
    policy_version: number | null;
    policy_rights: string | null;
    policy_trust_class: string | null;
    run_status: string;
    fetched_at: Date;
    verified_at: Date;
    body_hash: string | null;
    has_interpretation: boolean;
  }>`
    select
      c.id::text as capture_id,
      c.run_id::text as run_id,
      s.key as source_key,
      r.policy_id::text as policy_id,
      sp.version as policy_version,
      sp.rights as policy_rights,
      sp.trust_class as policy_trust_class,
      r.status as run_status,
      c.fetched_at,
      c.verified_at,
      c.body_hash,
      exists(select 1 from interpretation i where i.run_id = r.id) as has_interpretation
    from capture c
    join run r on r.id = c.run_id
    join scope sc on sc.id = r.scope_id
    join source s on s.id = sc.source_id
    left join source_policy sp on sp.id = r.policy_id
    order by c.id
  `.execute(db);

  const dispatchRows = await sql<{
    dispatch_id: string;
    run_id: string;
    source_key: string;
    policy_id: string | null;
    policy_version: number | null;
    policy_rights: string | null;
    policy_trust_class: string | null;
    run_status: string;
    event_at: Date;
    outcome: string | null;
    capture_id: string | null;
    body_hash: string;
    capture_body_hash: string | null;
    capture_fetched_at: Date | null;
    has_interpretation: boolean;
  }>`
    select
      d.id::text as dispatch_id,
      d.run_id::text as run_id,
      s.key as source_key,
      r.policy_id::text as policy_id,
      sp.version as policy_version,
      sp.rights as policy_rights,
      sp.trust_class as policy_trust_class,
      r.status as run_status,
      d.event_at,
      d.outcome,
      d.capture_id::text as capture_id,
      d.body_hash,
      c.body_hash as capture_body_hash,
      c.fetched_at as capture_fetched_at,
      exists(select 1 from interpretation i where i.run_id = r.id) as has_interpretation
    from dispatch_event d
    join run r on r.id = d.run_id
    join scope sc on sc.id = r.scope_id
    join source s on s.id = sc.source_id
    left join source_policy sp on sp.id = r.policy_id
    left join capture c on c.id = d.capture_id
    where d.body_hash is not null
    order by d.id
  `.execute(db);

  const bodylessOutcomeResult = await sql<{ count: string }>`
    select count(*)::text as count from dispatch_event
    where phase = 'outcome' and body_hash is null
  `.execute(db);

  const refsByHash = new Map<string, EvidenceReference[]>();
  let rawHashCaptureCount = 0;
  let captureReferenceCount = 0;
  let bodylessCaptureCount = 0;
  let unresolvedAuthorization = 0;
  const addReference = (sha256: string, value: EvidenceReference): void => {
    const list = refsByHash.get(sha256) ?? [];
    list.push(value);
    refsByHash.set(sha256, list);
  };

  for (const row of captureRows.rows) {
    if (row.body_hash === null) {
      bodylessCaptureCount += 1;
      continue;
    }
    rawHashCaptureCount += 1;
    const effectiveHash = row.body_hash;
    const classification: 'ordinary' | 'failed_diagnostic' =
      row.run_status === 'failed' && !row.has_interpretation ? 'failed_diagnostic' : 'ordinary';
    const policy =
      row.policy_id !== null && row.policy_version !== null && row.policy_rights !== null && row.policy_trust_class !== null
        ? { version: row.policy_version, rights: row.policy_rights, trust_class: row.policy_trust_class }
        : null;
    const permission = referencePermission({
      config,
      evaluationTime,
      sourceKey: row.source_key,
      policy,
      classification,
      capturedAt: new Date(row.fetched_at),
      retainUntil: blobByHash.get(effectiveHash)?.retain_until ?? null,
    });
    if (permission.reason !== null && UNRESOLVED_AUTHORIZATION_REASONS.has(permission.reason)) {
      unresolvedAuthorization += 1;
    }
    captureReferenceCount += 1;
    addReference(effectiveHash, {
      kind: 'capture',
      id: row.capture_id,
      runId: row.run_id,
      sourceKey: row.source_key,
      policyId: row.policy_id,
      capturedAt: new Date(row.fetched_at).toISOString(),
      classification,
      permission: permission.permission,
      permittedUntil: permission.permittedUntil,
      reason: permission.reason,
    });
  }

  const captureRefsByCaptureId = new Map<string, EvidenceReference>();
  for (const refs of refsByHash.values()) {
    for (const ref of refs) {
      if (ref.kind === 'capture') captureRefsByCaptureId.set(ref.id, ref);
    }
  }

  let dispatchHashReferenceCount = 0;
  let diagnosticFingerprints = 0;
  for (const row of dispatchRows.rows) {
    dispatchHashReferenceCount += 1;
    const linkedCaptureRef =
      row.capture_id !== null &&
      row.outcome === 'captured' &&
      row.capture_body_hash === row.body_hash
        ? captureRefsByCaptureId.get(row.capture_id) ?? null
        : null;
    if (linkedCaptureRef) {
      addReference(row.body_hash, {
        kind: 'dispatch',
        id: row.dispatch_id,
        runId: row.run_id,
        sourceKey: row.source_key,
        policyId: row.policy_id,
        capturedAt: row.capture_fetched_at ? new Date(row.capture_fetched_at).toISOString() : new Date(row.event_at).toISOString(),
        classification: 'retained_capture_link',
        permission: linkedCaptureRef.permission,
        permittedUntil: linkedCaptureRef.permittedUntil,
        reason: linkedCaptureRef.permission === 'permitted' ? 'LINKED_CAPTURE' : linkedCaptureRef.reason,
      });
    } else {
      diagnosticFingerprints += 1;
      addReference(row.body_hash, {
        kind: 'dispatch',
        id: row.dispatch_id,
        runId: row.run_id,
        sourceKey: row.source_key,
        policyId: row.policy_id,
        capturedAt: new Date(row.event_at).toISOString(),
        classification: 'diagnostic_fingerprint',
        permission: 'excluded',
        permittedUntil: null,
        reason: 'DISPATCH_FINGERPRINT_NOT_RETAINED',
      });
    }
  }

  const entries: EvidenceInventoryEntry[] = [];
  let requiredRetainedReferences = 0;
  let expiredReferences = 0;
  let excludedReferences = 0;
  let distinctRequiredHashes = 0;
  for (const sha256 of [...refsByHash.keys()].sort()) {
    const refs = refsByHash.get(sha256)!;
    const permittedRefs = refs.filter((ref) => ref.permission === 'permitted');
    for (const ref of refs) {
      if (ref.permission === 'permitted') requiredRetainedReferences += 1;
      else if (ref.permission === 'expired') expiredReferences += 1;
      else excludedReferences += 1;
    }
    if (permittedRefs.length > 0) distinctRequiredHashes += 1;
    const blob = blobByHash.get(sha256) ?? null;
    const base = {
      sha256,
      storageKey: blob?.storage_key ?? null,
      sizeBytes: blob?.size_bytes ?? null,
      blobRetainUntil: blob?.retain_until ? new Date(blob.retain_until).toISOString() : null,
      refs,
      archivedBytes: '0',
      verifiedSha256: null,
    };
    if (permittedRefs.length === 0) {
      const allExpired = refs.every((ref) => ref.permission === 'expired');
      const excluded = refs.find((ref) => ref.permission === 'excluded');
      entries.push({
        ...base,
        status: allExpired ? 'expired' : 'excluded',
        reason: allExpired ? 'RETENTION_EXPIRED' : excluded?.reason ?? 'POLICY_EXCLUDED',
      });
      continue;
    }
    if (!blob) {
      entries.push({ ...base, status: 'missing', reason: 'BLOB_METADATA_MISSING' });
      continue;
    }
    const expectedStorageKey = `${sha256}.bin`;
    if (!blob.storage_key || blob.storage_key !== expectedStorageKey || !/^[0-9a-f]{64}$/.test(sha256)) {
      entries.push({ ...base, status: 'corrupt', reason: 'INVALID_STORAGE_KEY' });
      continue;
    }
    if (!/^\d+$/.test(blob.size_bytes)) {
      entries.push({ ...base, status: 'missing', reason: 'INVALID_SIZE_METADATA' });
      continue;
    }
    try {
      const file = await hashRegularFile(path.join(evidenceRoot, expectedStorageKey));
      if (file.sizeBytes !== blob.size_bytes) {
        entries.push({ ...base, status: 'corrupt', reason: 'BODY_SIZE_MISMATCH' });
      } else if (file.sha256 !== sha256) {
        entries.push({ ...base, status: 'corrupt', reason: 'BODY_HASH_MISMATCH' });
      } else {
        entries.push({ ...base, status: 'backed_up', verifiedSha256: sha256, reason: null });
      }
    } catch (error) {
      const problem = classifyProblem(error);
      entries.push({ ...base, status: problem.status, reason: problem.reason });
    }
  }

  const referencedHashes = new Set(entries.map((entry) => entry.sha256));
  let unreferencedBlobCount = 0;
  for (const sha256 of blobByHash.keys()) {
    if (!referencedHashes.has(sha256)) unreferencedBlobCount += 1;
  }
  let unreferencedPhysicalFileCount = 0;
  try {
    const names = await readdir(evidenceRoot);
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.bin$/.test(name)) continue;
      const info = await lstat(path.join(evidenceRoot, name));
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (!referencedHashes.has(name.slice(0, -4))) unreferencedPhysicalFileCount += 1;
    }
  } catch {
    throw new RecoveryError('EVIDENCE_INVENTORY_IO', {
      status: 'error',
      exitCode: 1,
      stage: 'evidence',
      message: 'could not enumerate evidence root',
    });
  }

  return {
    entries,
    counts: {
      rawHashCaptureCount,
      captureReferenceCount,
      dispatchHashReferenceCount,
      bodylessCaptureCount,
      bodylessOutcomeCount: Number(bodylessOutcomeResult.rows[0]?.count ?? 0),
      diagnosticFingerprints,
      requiredRetainedReferences,
      distinctRequiredHashes,
      expiredReferences,
      excludedReferences,
      unresolvedAuthorization,
      unreferencedBlobCount,
      unreferencedPhysicalFileCount,
    },
  };
}

export interface CompleteWriteHandle {
  write(
    buffer: Buffer,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesWritten: number }>;
}

export async function writeBufferCompletely(
  handle: CompleteWriteHandle,
  buffer: Buffer,
  length: number,
): Promise<void> {
  let offset = 0;
  while (offset < length) {
    const result = await handle.write(buffer, offset, length - offset, null);
    if (!result || !Number.isFinite(result.bytesWritten) || result.bytesWritten <= 0) {
      throw new Error('WRITE_NO_PROGRESS');
    }
    if (result.bytesWritten > length - offset) {
      throw new Error('WRITE_INVALID_PROGRESS');
    }
    offset += result.bytesWritten;
  }
}

function checkpointIoError(message: string): RecoveryError {
  return new RecoveryError('CHECKPOINT_IO', {
    status: 'error',
    exitCode: 1,
    stage: 'checkpoint',
    message,
  });
}

export async function copyEvidenceInventory(
  inventory: EvidenceInventory,
  sourceRoot: string,
  destRoot: string,
): Promise<EvidenceInventoryEntry[]> {
  try {
    await mkdir(destRoot, { recursive: true, mode: 0o700 });
    await chmod(destRoot, 0o700);
  } catch {
    throw checkpointIoError('could not prepare checkpoint evidence directory');
  }
  const updated: EvidenceInventoryEntry[] = [];
  for (const entry of inventory.entries) {
    if (entry.status !== 'backed_up') {
      updated.push({ ...entry, archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    if (
      !entry.storageKey ||
      entry.sizeBytes === null ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      entry.storageKey !== `${entry.sha256}.bin`
    ) {
      updated.push({ ...entry, status: 'corrupt', reason: 'INVALID_STORAGE_KEY', archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    const sourcePath = path.join(sourceRoot, entry.storageKey);
    const destPath = path.join(destRoot, `${entry.sha256}.bin`);
    let sourceInfo;
    try {
      sourceInfo = await lstat(sourcePath);
    } catch {
      updated.push({ ...entry, status: 'missing', reason: 'BODY_FILE_MISSING', archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
      updated.push({ ...entry, status: 'corrupt', reason: 'BODY_NOT_REGULAR', archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    if (String(sourceInfo.size) !== entry.sizeBytes) {
      updated.push({ ...entry, status: 'corrupt', reason: 'BODY_SIZE_MISMATCH', archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    let sourceHandle;
    try {
      const noFollow = constants.O_NOFOLLOW ?? 0;
      sourceHandle = await open(sourcePath, constants.O_RDONLY | noFollow);
    } catch {
      updated.push({ ...entry, status: 'corrupt', reason: 'BODY_UNREADABLE', archivedBytes: '0', verifiedSha256: null });
      continue;
    }
    let destHandle;
    try {
      let statInfo;
      try {
        statInfo = await sourceHandle.stat();
      } catch {
        updated.push({ ...entry, status: 'corrupt', reason: 'BODY_UNREADABLE', archivedBytes: '0', verifiedSha256: null });
        continue;
      }
      if (!statInfo.isFile() || String(statInfo.size) !== entry.sizeBytes) {
        updated.push({ ...entry, status: 'corrupt', reason: 'BODY_SIZE_MISMATCH', archivedBytes: '0', verifiedSha256: null });
        continue;
      }
      try {
        destHandle = await open(destPath, 'wx', 0o600);
      } catch {
        throw checkpointIoError('could not create copied evidence file');
      }
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let total = 0n;
      for (;;) {
        let read;
        try {
          read = await sourceHandle.read(buffer, 0, buffer.length, null);
        } catch {
          let closeFailed = false;
          try {
            await destHandle.close();
          } catch {
            closeFailed = true;
          }
          destHandle = undefined;
          if (closeFailed) throw checkpointIoError('could not close copied evidence file');
          try {
            await rm(destPath, { force: true });
          } catch {
            throw checkpointIoError('could not remove failed copied evidence file');
          }
          updated.push({ ...entry, status: 'corrupt', reason: 'BODY_UNREADABLE', archivedBytes: '0', verifiedSha256: null });
          break;
        }
        if (read.bytesRead === 0) break;
        total += BigInt(read.bytesRead);
        hash.update(buffer.subarray(0, read.bytesRead));
        try {
          await writeBufferCompletely(destHandle, buffer, read.bytesRead);
        } catch (error) {
          throw checkpointIoError(
            error instanceof Error && error.message === 'WRITE_NO_PROGRESS'
              ? 'copied evidence write made no progress'
              : 'could not write copied evidence file',
          );
        }
      }
      if (!destHandle) continue;
      try {
        await destHandle.sync();
      } catch {
        throw checkpointIoError('could not sync copied evidence file');
      }
      try {
        await destHandle.close();
      } catch {
        throw checkpointIoError('could not close copied evidence file');
      }
      destHandle = undefined;
      if (total.toString() !== entry.sizeBytes) {
        try {
          await rm(destPath, { force: true });
        } catch {
          throw checkpointIoError('could not remove mismatched copied evidence file');
        }
        updated.push({ ...entry, status: 'corrupt', reason: 'BODY_SIZE_MISMATCH', archivedBytes: '0', verifiedSha256: null });
        continue;
      }
      const digest = hash.digest('hex');
      if (digest !== entry.sha256) {
        try {
          await rm(destPath, { force: true });
        } catch {
          throw checkpointIoError('could not remove mismatched copied evidence file');
        }
        updated.push({ ...entry, status: 'corrupt', reason: 'BODY_HASH_MISMATCH', archivedBytes: '0', verifiedSha256: null });
        continue;
      }
      try {
        await chmod(destPath, 0o600);
      } catch {
        throw checkpointIoError('could not set copied evidence file permissions');
      }
      updated.push({
        ...entry,
        status: 'backed_up',
        archivedBytes: entry.sizeBytes,
        verifiedSha256: entry.sha256,
        reason: null,
      });
    } finally {
      await sourceHandle.close().catch(() => {});
      if (destHandle) await destHandle.close().catch(() => {});
    }
  }
  return updated;
}

export function summarizeEvidenceInventory(inventory: EvidenceInventory): EvidenceSummary {
  const statuses = emptyStatuses();
  for (const entry of inventory.entries) statuses[entry.status] += 1;
  const permittedEvidenceComplete =
    statuses.missing === 0 &&
    statuses.corrupt === 0 &&
    inventory.counts.unresolvedAuthorization === 0;
  const referencedEntries = inventory.entries.filter((entry) =>
    entry.refs.some((ref) => ref.classification !== 'diagnostic_fingerprint'),
  );
  const allReferencedBodiesBackedUp = referencedEntries.every((entry) => entry.status === 'backed_up');
  const policyLimited =
    statuses.expired > 0 ||
    statuses.excluded > 0 ||
    inventory.entries.some((entry) => entry.refs.some((ref) => ref.permission !== 'permitted'));
  return {
    statuses,
    permittedEvidenceComplete,
    allReferencedBodiesBackedUp,
    evidenceState: !permittedEvidenceComplete ? 'partial' : policyLimited ? 'policy_limited' : 'complete',
  };
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export async function readPublicTableCounts(db: Executor): Promise<Record<string, string>> {
  const tables = await sql<{ table_name: string }>`
    select c.relname as table_name
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    order by c.relname
  `.execute(db);
  const counts: Record<string, string> = {};
  for (const table of tables.rows) {
    const result = await sql<{ count: string }>`
      select count(*)::text as count from ${sql.raw(quoteIdent('public'))}.${sql.raw(quoteIdent(table.table_name))}
    `.execute(db);
    counts[table.table_name] = result.rows[0]?.count ?? '0';
  }
  return counts;
}

export async function listPublicViews(db: Executor): Promise<string[]> {
  const views = await sql<{ view_name: string }>`
    select c.relname as view_name
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('v', 'm')
    order by c.relname
  `.execute(db);
  return views.rows.map((row) => row.view_name);
}

export async function readSchemaMigrations(
  db: Executor,
): Promise<Array<{ filename: string; appliedAt: string }>> {
  const rows = await sql<{ filename: string; applied_at: Date }>`
    select filename, applied_at from schema_migrations order by filename
  `.execute(db);
  return rows.rows.map((row) => ({
    filename: row.filename,
    appliedAt: new Date(row.applied_at).toISOString(),
  }));
}

export async function readPolicyScheduleProjection(
  db: Executor,
  config: LedgerBackupConfig,
): Promise<Record<string, unknown>> {
  const market = await db
    .selectFrom('market')
    .select(['key', 'country', 'region', 'display_name', 'tz'])
    .orderBy('key')
    .execute();
  const sources = await db
    .selectFrom('source')
    .select(['id', 'key', 'store_name', 'homepage', 'enabled'])
    .orderBy('key')
    .execute();
  const policies = await sql<{
    id: string;
    source_key: string;
    version: number;
    rights: string;
    trust_class: string;
    reviewed_at: Date;
  }>`
    select p.id::text as id, s.key as source_key, p.version, p.rights, p.trust_class, p.reviewed_at
    from source_policy p join source s on s.id = p.source_id
    order by s.key, p.version
  `.execute(db);
  const scopes = await sql<{
    id: string;
    source_key: string;
    market_key: string;
    locale: string;
    channel: string;
    assortment: string;
    boundary_version: number;
    active_from: Date;
    active_until: Date | null;
  }>`
    select sc.id::text as id, s.key as source_key, m.key as market_key,
           sc.locale, sc.channel, sc.assortment, sc.boundary_version, sc.active_from, sc.active_until
    from scope sc
    join source s on s.id = sc.source_id
    join market m on m.id = sc.market_id
    order by sc.id
  `.execute(db);
  const enrollments = await sql<{
    id: string;
    source_key: string;
    scope_id: string;
    policy_id: string;
    starts_on: string;
    ends_before: string | null;
    timezone: string;
    opens_local: string;
    boundary_digest: string;
    adapter_build: string;
    rules_version: string;
    catalog_version: string;
    created_by: string;
    reason: string;
  }>`
    select e.id::text as id, s.key as source_key, e.scope_id::text as scope_id,
           e.policy_id::text as policy_id, to_char(e.starts_on, 'YYYY-MM-DD') as starts_on,
           case when e.ends_before is null then null else to_char(e.ends_before, 'YYYY-MM-DD') end as ends_before,
           e.timezone, e.opens_local::text as opens_local, e.boundary_digest,
           e.adapter_build, e.rules_version, e.catalog_version, e.created_by, e.reason
    from daily_enrollment e
    join scope sc on sc.id = e.scope_id
    join source s on s.id = sc.source_id
    order by e.id
  `.execute(db);
  const originSafety = await sql<{
    origin: string;
    blocked_at: Date | null;
    block_reason: string | null;
    next_allowed_at: Date | null;
    updated_at: Date;
  }>`
    select origin,
      case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at,
      block_reason,
      case when next_allowed_at = '-infinity'::timestamptz then null else next_allowed_at end as next_allowed_at,
      updated_at
    from origin_safety order by origin
  `.execute(db);
  const legacy = 'semanticConfigDigest' in config ? config : null;
  return {
    reviewedConfig: {
      watchlistVersion: legacy ? legacy.watchlistVersion : null,
      catalogDigest: legacy ? legacy.catalogDigest : null,
      semanticConfigDigest: legacy ? legacy.semanticConfigDigest : null,
      provisionDigest: config.provisionDigest,
      pins: legacy ? legacy.pins : null,
      boundaryDigests: Object.fromEntries(
        config.sourceKeys.map((sourceKey) => [sourceKey, config.boundary(sourceKey).boundaryDigest]),
      ),
      adapterBuilds: config.adapterBuilds,
      rulesVersion: config.rulesVersion,
      catalogVersion: legacy ? legacy.catalogVersion : null,
      safetyPolicy: config.safetyPolicy,
    },
    market: market.map((row) => ({
      key: row.key,
      country: row.country,
      region: row.region,
      displayName: row.display_name,
      tz: row.tz,
    })),
    sources: sources.map((row) => ({
      id: String(row.id),
      key: row.key,
      storeName: row.store_name,
      homepage: row.homepage,
      enabled: row.enabled,
    })),
    policies: policies.rows.map((row) => ({
      id: row.id,
      sourceKey: row.source_key,
      version: row.version,
      rights: row.rights,
      trustClass: row.trust_class,
      reviewedAt: new Date(row.reviewed_at).toISOString(),
    })),
    scopes: scopes.rows.map((row) => ({
      id: row.id,
      sourceKey: row.source_key,
      marketKey: row.market_key,
      locale: row.locale,
      channel: row.channel,
      assortment: row.assortment,
      boundaryVersion: row.boundary_version,
      activeFrom: new Date(row.active_from).toISOString(),
      activeUntil: row.active_until ? new Date(row.active_until).toISOString() : null,
    })),
    enrollments: enrollments.rows,
    originSafety: originSafety.rows.map((row) => ({
      origin: row.origin,
      blockedAt: row.blocked_at ? new Date(row.blocked_at).toISOString() : null,
      blockReason: row.block_reason,
      nextAllowedAt: row.next_allowed_at ? new Date(row.next_allowed_at).toISOString() : null,
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
  };
}

async function writeExclusive(filePath: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> {
  const handle = await open(filePath, 'wx', mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(filePath, mode);
}

async function writeJsonExclusive(filePath: string, value: unknown): Promise<void> {
  await writeExclusive(filePath, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

async function tryReadAppVersion(): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(path.resolve('package.json'), 'utf8')) as { version?: unknown };
    return typeof raw.version === 'string' ? raw.version : null;
  } catch {
    return null;
  }
}

async function tryReadGitCommit(): Promise<string | null> {
  try {
    const result = await promisify(execFile)('git', ['rev-parse', 'HEAD'], {
      cwd: path.resolve('.'),
      timeout: 2000,
    });
    const text = result.stdout.trim();
    return /^[0-9a-f]{40}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

export interface CheckpointOptions {
  reviewed: ReviewedConfigSnapshot;
  evidenceDir: string;
  backupParent: string;
  connection: ParsedPostgresConnection;
  pgDump: { program: string; version: string; major: number };
}

export function classifyCheckpointOutcome(input: {
  permittedEvidenceComplete: boolean;
  evidenceState: 'complete' | 'policy_limited' | 'partial';
  reconciledAttempts: number;
  newOriginStops: number;
}): { status: 'completed' | 'attention'; code: string; exitCode: number } {
  const attention =
    !input.permittedEvidenceComplete ||
    input.reconciledAttempts > 0 ||
    input.newOriginStops > 0;
  const code = !input.permittedEvidenceComplete
    ? 'EVIDENCE_PARTIAL'
    : input.reconciledAttempts > 0 || input.newOriginStops > 0
      ? 'ATTEMPTS_RECONCILED'
      : input.evidenceState === 'policy_limited'
        ? 'POLICY_LIMITED'
        : 'COMPLETE';
  return {
    status: attention ? 'attention' : 'completed',
    code,
    exitCode: attention ? 2 : 0,
  };
}

export interface CheckpointSummary {
  status: 'completed' | 'attention';
  code: string;
  checkpointId: string;
  ledgerId: string;
  profile: BackupProfile;
  databaseDump: 'complete';
  evidence: 'complete' | 'policy_limited' | 'partial';
  permittedEvidenceComplete: boolean;
  allReferencedBodiesBackedUp: boolean;
  reconciledAttempts: number;
  newOriginStops: number;
  referencedHashes: number;
  backedUpHashes: number;
  expiredHashes: number;
  excludedHashes: number;
  missingHashes: number;
  corruptHashes: number;
  dumpBytes: string;
  uniqueBodyBytes: string;
  startedAt: string;
  finishedAt: string;
}

export interface CheckpointResult {
  summary: CheckpointSummary;
  exitCode: number;
  checkpointDir: string;
}

function makeCheckpointId(startedAt: Date): string {
  const stamp = startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

async function createPartialDirectory(backupParent: string, checkpointId: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = attempt === 0 ? checkpointId : `${checkpointId.slice(0, -8)}${randomBytes(4).toString('hex')}`;
    const partial = path.join(backupParent, `.partial-${suffix}`);
    try {
      await mkdir(partial, { mode: 0o700 });
      await chmod(partial, 0o700);
      return partial;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
        throw new RecoveryError('BACKUP_DIR_IO', {
          status: 'error',
          exitCode: 1,
          stage: 'checkpoint',
          message: 'could not create private checkpoint directory',
        });
      }
    }
  }
  throw new RecoveryError('BACKUP_DIR_IO', {
    status: 'error',
    exitCode: 1,
    stage: 'checkpoint',
    message: 'could not allocate a fresh checkpoint directory',
  });
}

export async function assertWriterConnectionIdentity(
  session: WriterSession,
  connection: ParsedPostgresConnection,
): Promise<void> {
  const row = await sql<{ database: string; user: string }>`
    select current_database() as database, session_user as user
  `.execute(session.db);
  if (
    row.rows[0]?.database !== connection.database ||
    row.rows[0]?.user !== connection.user
  ) {
    throw new RecoveryError('CONNECTION_IDENTITY_MISMATCH', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'writer connection does not match intended connection mapping',
    });
  }
}

export async function checkpoint(
  session: WriterSession,
  ctx: DailyContext,
  options: CheckpointOptions,
): Promise<CheckpointResult> {
  const startedAt = new Date();
  const checkpointId = makeCheckpointId(startedAt);
  const profile: BackupProfile = ctx.profile;
  const reviewed = options.reviewed;
  if (
    ctx.config.marketKey !== reviewed.config.marketKey ||
    JSON.stringify(ctx.config.safetyPolicy) !== JSON.stringify(reviewed.config.safetyPolicy)
  ) {
    throw new DailyError('CONFIG_DRIFT', 'checkpoint reviewed config differs from active context');
  }
  if (ctx.evidenceDir !== options.evidenceDir) {
    throw new DailyError('EVIDENCE_DIR_REQUIRED', 'checkpoint evidence directory context mismatch');
  }
  const backupParentInfo = await lstat(options.backupParent);
  if (!backupParentInfo.isDirectory() || backupParentInfo.isSymbolicLink()) {
    throw new RecoveryError('BACKUP_DIR_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'backup parent must be a real private directory',
    });
  }

  await assertWriterConnectionIdentity(session, options.connection);
  const serverVersionRow = await sql<{ server_version_num: string; server_version: string }>`
    select current_setting('server_version_num') as server_version_num,
           current_setting('server_version') as server_version
  `.execute(session.db);
  const serverVersionNum = serverVersionRow.rows[0]?.server_version_num ?? '';
  const serverMajor = Math.floor(Number(serverVersionNum) / 10000);
  if (!Number.isFinite(serverMajor) || serverMajor <= 0) {
    throw new RecoveryError('SERVER_VERSION_UNAVAILABLE', {
      status: 'error',
      exitCode: 1,
      stage: 'preflight',
      message: 'could not determine PostgreSQL server version',
    });
  }
  if (options.pgDump.major < serverMajor) {
    throw new RecoveryError('PG_DUMP_TOO_OLD', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      info: { dumpMajor: options.pgDump.major, serverMajor },
      message: 'pg_dump is older than the PostgreSQL server',
    });
  }

  let preparation: ReconciledCheckpointPreparation | null = null;
  let partialDir: string | null = null;
  let promoted = false;
  try {
    preparation = await prepareCheckpoint(session, ctx);
    const prep = preparation;
    partialDir = await createPartialDirectory(options.backupParent, checkpointId);
    const dumpPath = path.join(partialDir, 'ledger.dump');
    const snapshotResult = await session.transaction(
      async (trx) => {
        const snapshotRow = await sql<{ snapshot_id: string; checkpoint_at: Date }>`
          select pg_export_snapshot() as snapshot_id, statement_timestamp() as checkpoint_at
        `.execute(trx);
        const snapshot = snapshotRow.rows[0];
        if (!snapshot || typeof snapshot.snapshot_id !== 'string') {
          throw new RecoveryError('SNAPSHOT_EXPORT_FAILED', {
            status: 'error',
            exitCode: 1,
            stage: 'snapshot',
          });
        }
        const migrations = await readSchemaMigrations(trx);
        const identity = await getLedgerIdentity(trx);
        const policySchedule = await readPolicyScheduleProjection(trx, ctx.config);
        const tableRowCounts = await readPublicTableCounts(trx);
        const inventory = await inspectEvidenceInventory(trx, ctx, prep.evaluationTime, options.evidenceDir);
        const dump = await withTemporaryPgPass(options.connection, (passfilePath) =>
          runPgTool({
            program: options.pgDump.program,
            args: [
              '--format=custom',
              '--no-owner',
              '--no-privileges',
              '--no-password',
              '--lock-wait-timeout=10s',
              `--snapshot=${snapshot.snapshot_id}`,
              `--file=${dumpPath}`,
            ],
            env: buildPgEnvironment(options.connection, passfilePath, {
              includePath: !path.isAbsolute(options.pgDump.program),
            }),
            stage: 'pg_dump',
            signal: session.signal,
          }).then((result) => {
            if (session.signal.aborted) {
              throw new RecoveryError('SESSION_LOST', {
                status: 'indeterminate',
                exitCode: 1,
                stage: 'pg_dump',
              });
            }
            return result;
          }),
        );
        void dump;
        return {
          checkpointAt: new Date(snapshot.checkpoint_at),
          migrations,
          identity,
          policySchedule,
          tableRowCounts,
          inventory,
        };
      },
      { isolationLevel: 'repeatable read', readOnly: true },
    );
    await session.assertOwned();
    await chmod(dumpPath, 0o600);

    const dumpInfo = await hashRegularFile(dumpPath);
    if (BigInt(dumpInfo.sizeBytes) <= 0n) {
      throw new RecoveryError('PG_DUMP_EMPTY', {
        status: 'error',
        exitCode: 1,
        stage: 'pg_dump',
        message: 'pg_dump produced an empty archive',
      });
    }

    const reviewedDir = path.join(partialDir, 'reviewed');
    const reviewedCatalogDir = path.join(reviewedDir, 'catalog');
    await mkdir(reviewedDir, { mode: 0o700 });
    await mkdir(reviewedCatalogDir, { mode: 0o700 });
    await chmod(reviewedDir, 0o700);
    await chmod(reviewedCatalogDir, 0o700);
    await writeExclusive(path.join(reviewedDir, 'watchlist-v1.json'), reviewed.watchlistRaw, 0o600);
    await writeExclusive(path.join(reviewedCatalogDir, 'watchlist-v1.json'), reviewed.catalogRaw, 0o600);

    const evidenceDir = path.join(partialDir, 'evidence');
    await mkdir(evidenceDir, { mode: 0o700 });
    await chmod(evidenceDir, 0o700);
    const copyEvaluationTime = await ctx.clock.wall();
    const copyInventory = await recheckEvidenceInventory(
      session.db,
      ctx,
      snapshotResult.inventory,
      copyEvaluationTime,
    );
    const copiedEntries = await copyEvidenceInventory(copyInventory, options.evidenceDir, evidenceDir);
    let finalInventory: EvidenceInventory = {
      entries: copiedEntries,
      counts: copyInventory.counts,
    };

    let liveIdentity: Record<string, unknown> | null = null;
    let storeId: string | null = null;
    if (profile === 'live') {
      const dotfilePath = path.join(options.evidenceDir, EVIDENCE_MANIFEST_NAME);
      let dotInfo;
      try {
        dotInfo = await lstat(dotfilePath);
      } catch {
        throw new RecoveryError('STORE_IDENTITY_MISMATCH', {
          status: 'refused',
          exitCode: 4,
          stage: 'evidence',
          message: 'live evidence identity dotfile missing',
        });
      }
      if (!dotInfo.isFile() || dotInfo.isSymbolicLink()) {
        throw new RecoveryError('STORE_IDENTITY_MISMATCH', {
          status: 'refused',
          exitCode: 4,
          stage: 'evidence',
          message: 'live evidence identity dotfile is not a regular file',
        });
      }
      const dotBytes = await readFile(dotfilePath);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(dotBytes.toString('utf8')) as Record<string, unknown>;
      } catch {
        throw new RecoveryError('STORE_IDENTITY_MISMATCH', {
          status: 'refused',
          exitCode: 4,
          stage: 'evidence',
          message: 'live evidence identity dotfile is not valid JSON',
        });
      }
      storeId = prep.storeId;
      if (parsed.ledgerId !== prep.identity.ledgerId || parsed.storeId !== storeId) {
        throw new RecoveryError('STORE_IDENTITY_MISMATCH', {
          status: 'refused',
          exitCode: 4,
          stage: 'evidence',
          message: 'live evidence identity does not match prepared binding',
        });
      }
      await writeExclusive(path.join(evidenceDir, EVIDENCE_MANIFEST_NAME), dotBytes, 0o600);
      liveIdentity = {
        path: `.ledger-evidence.json`,
        storeId,
        sha256: sha256Bytes(dotBytes),
        bytes: String(dotBytes.length),
      };
    }

    const finalEvaluationTime = await ctx.clock.wall();
    const finalRecheck = await recheckEvidenceInventory(
      session.db,
      ctx,
      finalInventory,
      finalEvaluationTime,
    );
    const backedUpBeforeFinal = new Set(
      finalInventory.entries.filter((entry) => entry.status === 'backed_up').map((entry) => entry.sha256),
    );
    for (const entry of finalRecheck.entries) {
      if (backedUpBeforeFinal.has(entry.sha256) && entry.status !== 'backed_up') {
        try {
          await rm(path.join(evidenceDir, `${entry.sha256}.bin`), { force: true });
        } catch {
          throw checkpointIoError('could not remove expired staged evidence file');
        }
      }
    }
    finalInventory = finalRecheck;
    const evidenceSummary = summarizeEvidenceInventory(finalInventory);

    const finishedAt = new Date();
    const manifest = {
      format: 1,
      checkpointId,
      profile,
      ledgerId: snapshotResult.identity.ledgerId,
      schemaContract: snapshotResult.identity.schemaContract,
      storeId,
      startedAt: startedAt.toISOString(),
      checkpointAt: snapshotResult.checkpointAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      evaluatedAt: finalEvaluationTime.toISOString(),
      clockMode: prep.clockMode,
      server: {
        serverVersion: serverVersionRow.rows[0]?.server_version ?? '',
        serverVersionNum,
        major: serverMajor,
      },
      client: {
        pgDumpVersion: options.pgDump.version,
        pgDumpMajor: options.pgDump.major,
      },
      runtime: {
        nodeVersion: process.version,
        appVersion: await tryReadAppVersion(),
        gitCommit: await tryReadGitCommit(),
      },
      schemaMigrations: snapshotResult.migrations,
      databaseArchive: {
        path: 'ledger.dump',
        bytes: dumpInfo.sizeBytes,
        sha256: dumpInfo.sha256,
      },
      reviewedFiles: {
        watchlist: {
          path: 'reviewed/watchlist-v1.json',
          bytes: String(reviewed.watchlistRaw.length),
          sha256: reviewed.watchlistSha256,
        },
        catalog: {
          path: 'reviewed/catalog/watchlist-v1.json',
          bytes: String(reviewed.catalogRaw.length),
          sha256: reviewed.catalogSha256,
        },
      },
      liveIdentity,
      policyAndSchedule: snapshotResult.policySchedule,
      tableRowCounts: snapshotResult.tableRowCounts,
      evidence: {
        entries: finalInventory.entries,
        counts: finalInventory.counts,
        statuses: evidenceSummary.statuses,
        permittedEvidenceComplete: evidenceSummary.permittedEvidenceComplete,
        allReferencedBodiesBackedUp: evidenceSummary.allReferencedBodiesBackedUp,
        evidence: evidenceSummary.evidenceState,
      },
      reconciliation: {
        attempts: prep.recovered,
        reconciledAttempts: prep.reconciledAttempts,
        newOriginStops: prep.newOriginStops,
      },
    };
    await writeJsonExclusive(path.join(partialDir, 'manifest.json'), manifest);
    await verifyCheckpoint(partialDir);
    await session.assertOwned();

    const finalDir = path.join(options.backupParent, checkpointId);
    try {
      await lstat(finalDir);
      throw new RecoveryError('CHECKPOINT_EXISTS', {
        status: 'refused',
        exitCode: 4,
        stage: 'publish',
        message: 'checkpoint directory already exists',
      });
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw new RecoveryError('BACKUP_DIR_IO', {
          status: 'error',
          exitCode: 1,
          stage: 'publish',
        });
      }
    }
    await rename(partialDir, finalDir);
    promoted = true;
    await session.assertOwned();

    const statuses = evidenceSummary.statuses;
    const uniqueBodyBytes = finalInventory.entries.reduce((sum, entry) => {
      if (entry.status !== 'backed_up') return sum;
      return sum + BigInt(entry.archivedBytes);
    }, 0n);
    const outcome = classifyCheckpointOutcome({
      permittedEvidenceComplete: evidenceSummary.permittedEvidenceComplete,
      evidenceState: evidenceSummary.evidenceState,
      reconciledAttempts: prep.reconciledAttempts,
      newOriginStops: prep.newOriginStops,
    });
    const summary: CheckpointSummary = {
      status: outcome.status,
      code: outcome.code,
      checkpointId,
      ledgerId: snapshotResult.identity.ledgerId,
      profile,
      databaseDump: 'complete',
      evidence: evidenceSummary.evidenceState,
      permittedEvidenceComplete: evidenceSummary.permittedEvidenceComplete,
      allReferencedBodiesBackedUp: evidenceSummary.allReferencedBodiesBackedUp,
      reconciledAttempts: prep.reconciledAttempts,
      newOriginStops: prep.newOriginStops,
      referencedHashes: finalInventory.entries.length,
      backedUpHashes: statuses.backed_up,
      expiredHashes: statuses.expired,
      excludedHashes: statuses.excluded,
      missingHashes: statuses.missing,
      corruptHashes: statuses.corrupt,
      dumpBytes: dumpInfo.sizeBytes,
      uniqueBodyBytes: uniqueBodyBytes.toString(),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    };
    return {
      summary,
      exitCode: outcome.exitCode,
      checkpointDir: finalDir,
    };
  } catch (error) {
    if (preparation !== null) {
      attachReconciliation(error, preparation.reconciledAttempts, preparation.newOriginStops);
    }
    if (error instanceof SessionError) throw error;
    if (error instanceof RecoveryError) throw error;
    if (error instanceof DailyError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
      const translated = new RecoveryError('CHECKPOINT_IO', {
        status: 'error',
        exitCode: 1,
        stage: 'checkpoint',
        message: 'checkpoint file operation failed',
      });
      if (preparation !== null) {
        attachReconciliation(translated, preparation.reconciledAttempts, preparation.newOriginStops);
      }
      throw translated;
    }
    throw error;
  } finally {
    if (partialDir && !promoted) {
      await rm(partialDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface VerifiedCheckpoint {
  manifest: Record<string, any>;
  checkpointDir: string;
  dumpBytes: string;
  verifiedBodyCount: number;
  verifiedBodyBytes: string;
}

export async function verifyCheckpoint(checkpointDir: string): Promise<VerifiedCheckpoint> {
  const root = path.resolve(checkpointDir);
  function fail(message: string): never {
    throw new RecoveryError('CHECKPOINT_VERIFY_FAILED', {
      status: 'error',
      exitCode: 1,
      stage: 'verify',
      message,
    });
  }
  async function assertRealDirectory(dir: string, message: string): Promise<void> {
    let info;
    try {
      info = await lstat(dir);
    } catch {
      fail(message);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) fail(message);
  }
  await assertRealDirectory(root, 'checkpoint directory missing or not a real directory');
  let manifestInfo;
  try {
    manifestInfo = await lstat(path.join(root, 'manifest.json'));
  } catch {
    fail('checkpoint manifest missing');
  }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) {
    fail('checkpoint manifest is not a regular file');
  }
  let manifest: Record<string, any>;
  try {
    manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')) as Record<string, any>;
  } catch {
    fail('checkpoint manifest is not valid JSON');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.format !== 1 ||
    (manifest.profile !== 'live' && manifest.profile !== 'simulation') ||
    typeof manifest.checkpointId !== 'string' ||
    typeof manifest.ledgerId !== 'string'
  ) {
    fail('checkpoint manifest format is invalid');
  }
  const dumpPath = path.join(root, 'ledger.dump');
  let dumpInfo;
  try {
    dumpInfo = await hashRegularFile(dumpPath);
  } catch {
    fail('checkpoint archive missing or unreadable');
  }
  if (
    dumpInfo.sizeBytes !== manifest.databaseArchive?.bytes ||
    dumpInfo.sha256 !== manifest.databaseArchive?.sha256 ||
    BigInt(dumpInfo.sizeBytes) <= 0n
  ) {
    fail('checkpoint archive size or hash differs from manifest');
  }
  const reviewedFiles: Array<[string, string]> = [
    ['watchlist', 'reviewed/watchlist-v1.json'],
    ['catalog', 'reviewed/catalog/watchlist-v1.json'],
  ];
  await assertRealDirectory(path.join(root, 'reviewed'), 'checkpoint reviewed directory missing or not a real directory');
  await assertRealDirectory(
    path.join(root, 'reviewed', 'catalog'),
    'checkpoint reviewed directory missing or not a real directory',
  );
  for (const [key, relative] of reviewedFiles) {
    const expected = manifest.reviewedFiles?.[key];
    let info;
    try {
      info = await hashRegularFile(path.join(root, relative));
    } catch {
      fail('reviewed config file missing');
    }
    if (
      !expected ||
      info.sha256 !== expected.sha256 ||
      info.sizeBytes !== expected.bytes
    ) {
      fail('reviewed config file differs from manifest');
    }
  }

  const evidenceDir = path.join(root, 'evidence');
  await assertRealDirectory(evidenceDir, 'checkpoint evidence directory missing');
  const evidenceSection = manifest.evidence;
  if (
    !evidenceSection ||
    typeof evidenceSection !== 'object' ||
    !Array.isArray(evidenceSection.entries)
  ) {
    fail('checkpoint evidence section missing or invalid');
  }
  const entries: any[] = evidenceSection.entries;
  const allowedEvidenceNames = new Set<string>();
  const seenHashes = new Set<string>();
  const statuses = emptyStatuses();
  let verifiedBodyCount = 0;
  let verifiedBodyBytes = 0n;
  const refKinds = new Set(['capture', 'dispatch']);
  const refClassifications = new Set([
    'ordinary',
    'failed_diagnostic',
    'retained_capture_link',
    'diagnostic_fingerprint',
  ]);
  const refPermissions = new Set(['permitted', 'expired', 'excluded']);
  const bodyStatuses = new Set(['backed_up', 'expired', 'excluded', 'missing', 'corrupt']);
  let captureReferenceCount = 0;
  let dispatchHashReferenceCount = 0;
  let diagnosticFingerprints = 0;
  let requiredRetainedReferences = 0;
  let distinctRequiredHashes = 0;
  let expiredReferences = 0;
  let excludedReferences = 0;
  let unresolvedAuthorization = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') fail('checkpoint evidence entry invalid');
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      fail('checkpoint evidence entry invalid');
    }
    if (seenHashes.has(entry.sha256)) fail('checkpoint evidence entry duplicated');
    seenHashes.add(entry.sha256);
    if (!bodyStatuses.has(entry.status)) fail('checkpoint evidence entry status invalid');
    statuses[entry.status as BodyStatus] += 1;
    if (!Array.isArray(entry.refs) || entry.refs.length === 0) fail('checkpoint evidence references missing');
    for (const ref of entry.refs) {
      if (!ref || typeof ref !== 'object') fail('checkpoint evidence reference invalid');
      if (!refKinds.has(ref.kind)) fail('checkpoint evidence reference invalid');
      if (typeof ref.id !== 'string' || ref.id.length === 0) fail('checkpoint evidence reference invalid');
      if (typeof ref.runId !== 'string' || ref.runId.length === 0) fail('checkpoint evidence reference invalid');
      if (typeof ref.sourceKey !== 'string' || ref.sourceKey.length === 0) fail('checkpoint evidence reference invalid');
      if (!(ref.policyId === null || typeof ref.policyId === 'string')) fail('checkpoint evidence reference invalid');
      if (typeof ref.capturedAt !== 'string' || Number.isNaN(Date.parse(ref.capturedAt))) {
        fail('checkpoint evidence reference invalid');
      }
      if (!refClassifications.has(ref.classification)) fail('checkpoint evidence reference invalid');
      if (!refPermissions.has(ref.permission)) fail('checkpoint evidence reference invalid');
      if (!(ref.reason === null || typeof ref.reason === 'string')) fail('checkpoint evidence reference invalid');
      if (ref.permission === 'excluded') {
        if (ref.permittedUntil !== null) fail('checkpoint evidence reference invalid');
      } else if (typeof ref.permittedUntil !== 'string' || Number.isNaN(Date.parse(ref.permittedUntil))) {
        fail('checkpoint evidence reference invalid');
      }
      if (ref.kind === 'capture') {
        captureReferenceCount += 1;
        if (ref.reason !== null && UNRESOLVED_AUTHORIZATION_REASONS.has(ref.reason)) {
          unresolvedAuthorization += 1;
        }
      } else {
        dispatchHashReferenceCount += 1;
      }
      if (ref.classification === 'diagnostic_fingerprint') diagnosticFingerprints += 1;
      if (ref.permission === 'permitted') requiredRetainedReferences += 1;
      else if (ref.permission === 'expired') expiredReferences += 1;
      else excludedReferences += 1;
    }
    if (entry.refs.some((ref: any) => ref.permission === 'permitted')) distinctRequiredHashes += 1;
    if (typeof entry.sizeBytes !== 'string' && entry.sizeBytes !== null) {
      fail('checkpoint evidence entry invalid');
    }
    if (typeof entry.archivedBytes !== 'string' || !/^\d+$/.test(entry.archivedBytes)) {
      fail('checkpoint evidence entry invalid');
    }
    if (!(entry.verifiedSha256 === null || (typeof entry.verifiedSha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.verifiedSha256)))) {
      fail('checkpoint evidence entry invalid');
    }
    if (!(entry.storageKey === null || typeof entry.storageKey === 'string')) {
      fail('checkpoint evidence entry invalid');
    }
    if (!(entry.blobRetainUntil === null || (typeof entry.blobRetainUntil === 'string' && !Number.isNaN(Date.parse(entry.blobRetainUntil))))) {
      fail('checkpoint evidence entry invalid');
    }
    if (entry.status !== 'backed_up') {
      if (entry.archivedBytes !== '0' || entry.verifiedSha256 !== null || typeof entry.reason !== 'string') {
        fail('checkpoint evidence entry is inconsistent with its status');
      }
      continue;
    }
    if (
      entry.reason !== null ||
      typeof entry.sizeBytes !== 'string' ||
      !/^\d+$/.test(entry.sizeBytes) ||
      entry.archivedBytes !== entry.sizeBytes ||
      entry.verifiedSha256 !== entry.sha256 ||
      entry.storageKey !== `${entry.sha256}.bin`
    ) {
      fail('checkpoint evidence entry is inconsistent with its status');
    }
    const name = `${entry.sha256}.bin`;
    allowedEvidenceNames.add(name);
    let info;
    try {
      info = await hashRegularFile(path.join(evidenceDir, name));
    } catch {
      fail('checkpoint evidence body missing or unreadable');
    }
    if (info.sha256 !== entry.sha256 || info.sizeBytes !== entry.sizeBytes) {
      fail('checkpoint evidence body differs from manifest');
    }
    verifiedBodyCount += 1;
    verifiedBodyBytes += BigInt(info.sizeBytes);
  }
  if (manifest.profile === 'live') {
    const live = manifest.liveIdentity;
    const dotPath = path.join(evidenceDir, EVIDENCE_MANIFEST_NAME);
    let dotInfo;
    try {
      dotInfo = await hashRegularFile(dotPath);
    } catch {
      fail('checkpoint live identity dotfile missing');
    }
    if (
      !live ||
      dotInfo.sha256 !== live.sha256 ||
      dotInfo.sizeBytes !== live.bytes ||
      live.storeId !== manifest.storeId
    ) {
      fail('checkpoint live identity dotfile differs from manifest');
    }
    allowedEvidenceNames.add(EVIDENCE_MANIFEST_NAME);
  } else if (await lstat(path.join(evidenceDir, EVIDENCE_MANIFEST_NAME)).then(() => true).catch(() => false)) {
    fail('simulation checkpoint unexpectedly contains a live identity dotfile');
  }
  let actualNames: string[];
  try {
    actualNames = await readdir(evidenceDir);
  } catch {
    fail('checkpoint evidence directory missing');
  }
  if (
    actualNames.some((name) => !allowedEvidenceNames.has(name)) ||
    [...allowedEvidenceNames].some((name) => !actualNames.includes(name))
  ) {
    fail('checkpoint contains unexpected evidence files');
  }

  const counts = evidenceSection.counts;
  if (!counts || typeof counts !== 'object') fail('checkpoint evidence counts missing');
  const countFields: Array<keyof EvidenceInventoryCounts> = [
    'rawHashCaptureCount',
    'captureReferenceCount',
    'dispatchHashReferenceCount',
    'bodylessCaptureCount',
    'bodylessOutcomeCount',
    'diagnosticFingerprints',
    'requiredRetainedReferences',
    'distinctRequiredHashes',
    'expiredReferences',
    'excludedReferences',
    'unresolvedAuthorization',
    'unreferencedBlobCount',
    'unreferencedPhysicalFileCount',
  ];
  for (const field of countFields) {
    const value = counts[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      fail('checkpoint evidence counts invalid');
    }
  }
  if (
    counts.captureReferenceCount !== captureReferenceCount ||
    counts.rawHashCaptureCount !== captureReferenceCount ||
    counts.dispatchHashReferenceCount !== dispatchHashReferenceCount ||
    counts.diagnosticFingerprints !== diagnosticFingerprints ||
    counts.requiredRetainedReferences !== requiredRetainedReferences ||
    counts.distinctRequiredHashes !== distinctRequiredHashes ||
    counts.expiredReferences !== expiredReferences ||
    counts.excludedReferences !== excludedReferences ||
    counts.unresolvedAuthorization !== unresolvedAuthorization
  ) {
    fail('checkpoint evidence counts differ from entries');
  }
  const manifestStatuses = evidenceSection.statuses;
  if (
    !manifestStatuses ||
    typeof manifestStatuses !== 'object' ||
    Object.keys(manifestStatuses).length !== 5 ||
    (['backed_up', 'expired', 'excluded', 'missing', 'corrupt'] as BodyStatus[]).some(
      (status) => manifestStatuses[status] !== statuses[status],
    )
  ) {
    fail('checkpoint evidence summary differs from entries');
  }
  const permittedEvidenceComplete =
    statuses.missing === 0 &&
    statuses.corrupt === 0 &&
    unresolvedAuthorization === 0;
  const referencedEntries = entries.filter((entry) =>
    entry.refs.some((ref: any) => ref.classification !== 'diagnostic_fingerprint'),
  );
  const allReferencedBodiesBackedUp = referencedEntries.every((entry) => entry.status === 'backed_up');
  const policyLimited =
    statuses.expired > 0 ||
    statuses.excluded > 0 ||
    entries.some((entry) => entry.refs.some((ref: any) => ref.permission !== 'permitted'));
  const evidenceState = !permittedEvidenceComplete ? 'partial' : policyLimited ? 'policy_limited' : 'complete';
  if (
    evidenceSection.permittedEvidenceComplete !== permittedEvidenceComplete ||
    evidenceSection.allReferencedBodiesBackedUp !== allReferencedBodiesBackedUp ||
    evidenceSection.evidence !== evidenceState
  ) {
    fail('checkpoint evidence summary differs from entries');
  }
  return {
    manifest,
    checkpointDir: root,
    dumpBytes: dumpInfo.sizeBytes,
    verifiedBodyCount,
    verifiedBodyBytes: verifiedBodyBytes.toString(),
  };
}

function pathContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function pathsOverlap(left: string, right: string): boolean {
  return pathContains(left, right) || pathContains(right, left);
}

export function assertPathOutsideRepository(root: string, repoRoot: string, code = 'PATH_IN_REPOSITORY'): string {
  const resolvedRoot = path.resolve(root);
  const resolvedRepo = path.resolve(repoRoot);
  if (!path.isAbsolute(root)) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'path must be absolute',
    });
  }
  if (pathsOverlap(resolvedRoot, resolvedRepo)) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'path overlaps the repository',
    });
  }
  return resolvedRoot;
}

export async function assertPrivateExistingDirectory(
  dir: string,
  code: string,
): Promise<string> {
  if (!path.isAbsolute(dir)) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'private directory must be an explicit absolute path',
    });
  }
  let info;
  try {
    info = await lstat(dir);
  } catch {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'private directory does not exist',
    });
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'private path must be a real directory',
    });
  }
  if ((info.mode & 0o077) !== 0) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'private directory must not grant group/other access',
    });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid !== null && info.uid !== uid) {
    throw new RecoveryError(code, {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'private directory must be owned by the operator',
    });
  }
  return realpath(dir);
}

export async function assertBackupRoots(
  repoRoot: string,
  evidenceDir: string,
  backupDir: string,
): Promise<{ evidenceRoot: string; backupRoot: string }> {
  const repoReal = await realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const evidenceRoot = await assertPrivateExistingDirectory(evidenceDir, 'EVIDENCE_DIR_INVALID');
  const backupRoot = await assertPrivateExistingDirectory(backupDir, 'BACKUP_DIR_INVALID');
  if (pathsOverlap(evidenceRoot, repoReal)) {
    throw new RecoveryError('EVIDENCE_DIR_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'evidence directory must be outside the repository',
    });
  }
  if (pathsOverlap(backupRoot, repoReal)) {
    throw new RecoveryError('BACKUP_DIR_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'backup directory must be outside the repository',
    });
  }
  if (pathsOverlap(evidenceRoot, backupRoot)) {
    throw new RecoveryError('BACKUP_DIR_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'backup directory must be distinct from the evidence root',
    });
  }
  return { evidenceRoot, backupRoot };
}

export function assertRestoreTargetsDistinct(input: {
  source: ParsedPostgresConnection;
  target: ParsedPostgresConnection;
  sourceHandle?: object;
  targetHandle?: object;
  sourceEvidenceRoot?: string;
  targetEvidenceRoot?: string;
}): void {
  if (!isLoopbackHost(input.source.host) || !isLoopbackHost(input.target.host)) {
    throw new RecoveryError('RESTORE_TARGET_NOT_LOOPBACK', {
      status: 'refused',
      exitCode: 4,
      stage: 'target-check',
      message: 'disposable restore targets must be loopback hosts',
    });
  }
  if (
    input.source.host === input.target.host &&
    input.source.port === input.target.port &&
    input.source.database === input.target.database
  ) {
    throw new RecoveryError('TARGET_EQUALS_SOURCE', {
      status: 'refused',
      exitCode: 4,
      stage: 'target-check',
      message: 'restore target must differ from source',
    });
  }
  if (input.sourceHandle && input.targetHandle && input.sourceHandle === input.targetHandle) {
    throw new RecoveryError('TARGET_HANDLE_REUSED', {
      status: 'refused',
      exitCode: 4,
      stage: 'target-check',
      message: 'source and target creation handles must be separate',
    });
  }
  if (input.sourceEvidenceRoot && input.targetEvidenceRoot) {
    const sourceRoot = path.resolve(input.sourceEvidenceRoot);
    const targetRoot = path.resolve(input.targetEvidenceRoot);
    if (pathsOverlap(sourceRoot, targetRoot)) {
      throw new RecoveryError('TARGET_EVIDENCE_OVERLAP', {
        status: 'refused',
        exitCode: 4,
        stage: 'target-check',
        message: 'restored evidence root must be distinct from source root',
      });
    }
  }
}

export interface RestoredCheckpoint {
  manifest: Record<string, any>;
  bodyCount: number;
  bodyBytes: string;
  dotfileRestored: boolean;
  withheldBodies: string[];
  missingBodyCount: number;
  corruptBodyCount: number;
}

export async function assertFreshRestoreTarget(connection: ParsedPostgresConnection): Promise<void> {
  const client = new pg.Client({
    connectionString: connectionToUrl(connection),
    connectionTimeoutMillis: 10000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const relations = await client.query<{ nspname: string; relname: string; relkind: string }>(
      `select n.nspname, c.relname, c.relkind
       from pg_catalog.pg_class c
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
         and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast_temp%'
       order by n.nspname, c.relname`,
    );
    const routines = await client.query<{ nspname: string; proname: string }>(
      `select n.nspname, p.proname
       from pg_catalog.pg_proc p
       join pg_catalog.pg_namespace n on n.oid = p.pronamespace
       where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
         and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast_temp%'
       order by n.nspname, p.proname`,
    );
    if (relations.rows.length > 0 || routines.rows.length > 0) {
      throw new RecoveryError('TARGET_NOT_EMPTY', {
        status: 'refused',
        exitCode: 4,
        stage: 'target-check',
        message: 'restore target must be freshly created and empty',
      });
    }
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new RecoveryError('TARGET_UNAVAILABLE', {
      status: 'error',
      exitCode: 1,
      stage: 'target-check',
      info: { errorCode: typeof code === 'string' ? code : 'UNKNOWN' },
    });
  } finally {
    await client.end().catch(() => {});
  }
}

export async function readServerIdentity(connection: ParsedPostgresConnection): Promise<{
  database: string;
  user: string;
  host: string | null;
  port: number | null;
  serverVersion: string;
  serverVersionNum: string;
}> {
  const client = new pg.Client({
    connectionString: connectionToUrl(connection),
    connectionTimeoutMillis: 10000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const result = await client.query<{
      database: string;
      user: string;
      host: string | null;
      port: number | null;
      server_version: string;
      server_version_num: string;
    }>(
      `select current_database() as database, session_user as user,
              inet_server_addr()::text as host, inet_server_port() as port,
              current_setting('server_version') as server_version,
              current_setting('server_version_num') as server_version_num`,
    );
    const row = result.rows[0];
    if (!row) throw new Error('no identity row');
    return {
      database: row.database,
      user: row.user,
      host: row.host,
      port: row.port !== null ? Number(row.port) : null,
      serverVersion: row.server_version,
      serverVersionNum: row.server_version_num,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function prepareRestoreEvidenceDirectory(dir: string): Promise<void> {
  if (!path.isAbsolute(dir)) {
    throw new RecoveryError('RESTORE_EVIDENCE_DIR_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'restore-evidence',
    });
  }
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new RecoveryError('RESTORE_EVIDENCE_DIR_INVALID', {
        status: 'refused',
        exitCode: 4,
        stage: 'restore-evidence',
      });
    }
    if ((info.mode & 0o077) !== 0) {
      throw new RecoveryError('RESTORE_EVIDENCE_DIR_INVALID', {
        status: 'refused',
        exitCode: 4,
        stage: 'restore-evidence',
      });
    }
    const entries = await readdir(dir);
    if (entries.length > 0) {
      throw new RecoveryError('TARGET_EVIDENCE_NOT_EMPTY', {
        status: 'refused',
        exitCode: 4,
        stage: 'restore-evidence',
      });
    }
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw new RecoveryError('RESTORE_EVIDENCE_DIR_INVALID', {
        status: 'refused',
        exitCode: 4,
        stage: 'restore-evidence',
      });
    }
    try {
      await mkdir(dir, { mode: 0o700 });
      await chmod(dir, 0o700);
    } catch {
      throw new RecoveryError('RESTORE_EVIDENCE_DIR_INVALID', {
        status: 'error',
        exitCode: 1,
        stage: 'restore-evidence',
      });
    }
  }
}

function safeDatabaseIdentifier(database: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) {
    throw new RecoveryError('TARGET_DATABASE_UNSAFE', {
      status: 'refused',
      exitCode: 4,
      stage: 'restore',
      message: 'restore database name must be a plain identifier',
    });
  }
  return database;
}

export async function restoreCheckpointIntoFreshTarget(input: {
  checkpointDir: string;
  targetConnection: ParsedPostgresConnection;
  targetEvidenceDir: string;
  pgRestore: { program: string; version?: string };
  evaluationTime?: Date;
}): Promise<RestoredCheckpoint> {
  const verified = await verifyCheckpoint(input.checkpointDir);
  await assertFreshRestoreTarget(input.targetConnection);
  await prepareRestoreEvidenceDirectory(input.targetEvidenceDir);
  const databaseName = safeDatabaseIdentifier(input.targetConnection.database);
  const dumpPath = path.join(verified.checkpointDir, 'ledger.dump');
  await withTemporaryPgPass(input.targetConnection, async (passfilePath) => {
    await runPgTool({
      program: input.pgRestore.program,
      args: [
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        '--single-transaction',
        '--no-password',
        `--dbname=${databaseName}`,
        dumpPath,
      ],
      env: buildPgEnvironment(input.targetConnection, passfilePath, {
        includePath: !path.isAbsolute(input.pgRestore.program),
      }),
      stage: 'pg_restore',
    });
  });

  const manifest = verified.manifest;
  const evaluationTime =
    input.evaluationTime ??
    (manifest.profile === 'simulation' && typeof manifest.evaluatedAt === 'string'
      ? new Date(manifest.evaluatedAt)
      : new Date());
  if (Number.isNaN(evaluationTime.getTime())) {
    throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
      status: 'error',
      exitCode: 1,
      stage: 'restore-evidence',
    });
  }
  let dotfileRestored = false;
  if (manifest.profile === 'live') {
    const sourceDot = path.join(verified.checkpointDir, 'evidence', EVIDENCE_MANIFEST_NAME);
    const dotBytes = await readFile(sourceDot);
    await writeExclusive(path.join(input.targetEvidenceDir, EVIDENCE_MANIFEST_NAME), dotBytes, 0o600);
    dotfileRestored = true;
  }
  let bodyCount = 0;
  let bodyBytes = 0n;
  const withheldBodies: string[] = [];
  let missingBodyCount = 0;
  let corruptBodyCount = 0;
  for (const entry of manifest.evidence?.entries ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.status === 'missing') missingBodyCount += 1;
    if (entry.status === 'corrupt') corruptBodyCount += 1;
    if (entry.status !== 'backed_up') continue;
    const permittedNow =
      Array.isArray(entry.refs) &&
      entryHasPermittedReferenceAt(entry.refs as EvidenceReference[], evaluationTime);
    if (!permittedNow) {
      withheldBodies.push(entry.sha256);
      continue;
    }
    const sourcePath = path.join(verified.checkpointDir, 'evidence', `${entry.sha256}.bin`);
    const destPath = path.join(input.targetEvidenceDir, `${entry.sha256}.bin`);
    const sourceInfo = await lstat(sourcePath);
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
      throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
        status: 'error',
        exitCode: 1,
        stage: 'restore-evidence',
      });
    }
    const sourceHandle = await open(
      sourcePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    let destHandle;
    try {
      try {
        destHandle = await open(destPath, 'wx', 0o600);
      } catch {
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let total = 0n;
      for (;;) {
        const read = await sourceHandle.read(buffer, 0, buffer.length, null);
        if (read.bytesRead === 0) break;
        total += BigInt(read.bytesRead);
        hash.update(buffer.subarray(0, read.bytesRead));
        try {
          await writeBufferCompletely(destHandle, buffer, read.bytesRead);
        } catch {
          throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
            status: 'error',
            exitCode: 1,
            stage: 'restore-evidence',
          });
        }
      }
      try {
        await destHandle.sync();
      } catch {
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      try {
        await destHandle.close();
      } catch {
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      destHandle = undefined;
      if (total.toString() !== entry.sizeBytes || hash.digest('hex') !== entry.sha256) {
        await rm(destPath, { force: true }).catch(() => {});
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      await chmod(destPath, 0o600);
      let copiedInfo;
      try {
        copiedInfo = await hashRegularFile(destPath);
      } catch {
        await rm(destPath, { force: true }).catch(() => {});
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      if (copiedInfo.sizeBytes !== entry.sizeBytes || copiedInfo.sha256 !== entry.sha256) {
        await rm(destPath, { force: true }).catch(() => {});
        throw new RecoveryError('RESTORE_EVIDENCE_FAILED', {
          status: 'error',
          exitCode: 1,
          stage: 'restore-evidence',
        });
      }
      bodyCount += 1;
      bodyBytes += total;
    } finally {
      await sourceHandle.close().catch(() => {});
      if (destHandle) await destHandle.close().catch(() => {});
    }
  }
  return {
    manifest,
    bodyCount,
    bodyBytes: bodyBytes.toString(),
    dotfileRestored,
    withheldBodies,
    missingBodyCount,
    corruptBodyCount,
  };
}

export interface IdentitySequenceRow {
  schemaName: string;
  tableName: string;
  columnName: string;
  sequenceName: string;
  increment: string;
  lastValue: string;
  isCalled: boolean;
  maxId: string;
}

export async function readIdentitySequenceState(db: Executor): Promise<IdentitySequenceRow[]> {
  const columns = await sql<{
    schema_name: string;
    table_name: string;
    column_name: string;
    sequence_name: string | null;
  }>`
    select n.nspname as schema_name, c.relname as table_name, a.attname as column_name,
           pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) as sequence_name
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = c.oid
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and a.attidentity in ('a', 'd') and a.attnum > 0 and not a.attisdropped
    order by n.nspname, c.relname, a.attname
  `.execute(db);
  const rows: IdentitySequenceRow[] = [];
  for (const column of columns.rows) {
    if (!column.sequence_name) {
      throw new RecoveryError('IDENTITY_SEQUENCE_MISSING', {
        status: 'error',
        exitCode: 1,
        stage: 'sequence-check',
      });
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column.sequence_name)) {
      throw new RecoveryError('IDENTITY_SEQUENCE_UNSAFE', {
        status: 'error',
        exitCode: 1,
        stage: 'sequence-check',
      });
    }
    const seqParts = column.sequence_name.split('.');
    const seqRelation = seqParts.length === 2
      ? `${quoteIdent(seqParts[0]!)}.${quoteIdent(seqParts[1]!)}`
      : quoteIdent(seqParts[0]!);
    const seqState = await sql<{ last_value: string; is_called: boolean }>`
      select last_value::text as last_value, is_called from ${sql.raw(seqRelation)}
    `.execute(db);
    const seqParams = await sql<{ increment_by: string }>`
      select seqincrement::text as increment_by from pg_sequence where seqrelid = to_regclass(${column.sequence_name})
    `.execute(db);
    const maxRow = await sql<{ max_id: string }>`
      select coalesce(max(${sql.raw(quoteIdent(column.column_name))}), 0)::text as max_id
      from ${sql.raw(quoteIdent(column.schema_name))}.${sql.raw(quoteIdent(column.table_name))}
    `.execute(db);
    const state = seqState.rows[0];
    const increment = seqParams.rows[0]?.increment_by;
    if (!state || increment === undefined) {
      throw new RecoveryError('IDENTITY_SEQUENCE_MISSING', {
        status: 'error',
        exitCode: 1,
        stage: 'sequence-check',
      });
    }
    rows.push({
      schemaName: column.schema_name,
      tableName: column.table_name,
      columnName: column.column_name,
      sequenceName: column.sequence_name,
      increment,
      lastValue: state.last_value,
      isCalled: state.is_called,
      maxId: maxRow.rows[0]?.max_id ?? '0',
    });
  }
  return rows;
}

export function assertIdentitySequenceSafety(rows: readonly IdentitySequenceRow[]): {
  ok: boolean;
  violations: string[];
  requiredTablesPresent: boolean;
} {
  const violations: string[] = [];
  const tableNames = new Set(rows.map((row) => row.tableName));
  const required = ['run', 'capture', 'interpretation', 'observation', 'publication'];
  if (rows.length === 0) violations.push('IDENTITY_LIST_EMPTY');
  const requiredTablesPresent = required.every((name) => tableNames.has(name));
  if (!requiredTablesPresent) violations.push('REQUIRED_IDENTITY_TABLE_MISSING');
  for (const row of rows) {
    try {
      const increment = BigInt(row.increment);
      const last = BigInt(row.lastValue);
      const max = BigInt(row.maxId);
      if (increment <= 0n) {
        violations.push(`${row.tableName}.${row.columnName}:NON_POSITIVE_INCREMENT`);
        continue;
      }
      const next = row.isCalled ? last + increment : last;
      if (max > 0n && next <= max) {
        violations.push(`${row.tableName}.${row.columnName}:NEXT_NOT_ABOVE_MAX`);
      }
    } catch {
      violations.push(`${row.tableName}.${row.columnName}:INVALID_NUMERIC_STATE`);
    }
  }
  return { ok: violations.length === 0, violations, requiredTablesPresent };
}
