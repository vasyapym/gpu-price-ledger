import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import type { DailyContext } from './daily-clock.js';
import { DailyError } from './errors.js';
import { filesystemAvailableBytes, readVerifiedEvidence } from './evidence.js';
import { verifyLiveEvidenceRoot } from './live-evidence.js';
import { HtmlDocumentError, parseInertHtml, screenInertDenial, type InertDocument } from '../sources/html-document.js';
import { normalizeIntlBytes } from '../sources/intl/adapter-support.js';
import { findSource } from '../sources/registry.js';
import {
  asRecord,
  inspectCaptureGeneric,
  sanitizeInspectionIssues,
  sanitizeInspectionRecord,
  type InspectionIssue,
  type InspectionScalar,
} from '../sources/capture-inspect.js';
import type { WriterSession } from './writer-session.js';

function isBinaryName(name: string): boolean {
  return /^[0-9a-f]{64}\.bin$/.test(name);
}

export interface StorageReport {
  ledgerId: string;
  ledgerIdMatched: boolean;
  storeId: string;
  database: {
    measuredBytes: string | null;
    measurementAvailable: boolean;
  };
  captures: {
    referencedCount: number;
    referencedBytes: string;
    uniqueHashCount: number;
    uniqueHashBytes: string;
  };
  physical: {
    flatBinCount: number;
    flatBinBytes: string;
    missingReferenceCount: number;
    unreferencedBodyCount: number;
    availableBytes: string | null;
  };
  growthByDate: Array<{ localDate: string; captureCount: number; referencedBytes: string }>;
  verification: 'metadata_only';
}

export async function storageReport(
  session: WriterSession,
  ctx: DailyContext,
): Promise<StorageReport> {
  const verified = await verifyLiveEvidenceRoot(session, ctx, {
    probe: false,
    requireReferencedBody: false,
  });
  let databaseBytes: string | null = null;
  let measurementAvailable = false;
  try {
    const result = await sql<{ bytes: string }>`select pg_database_size(current_database())::text as bytes`.execute(
      session.db,
    );
    if (result.rows[0]?.bytes !== undefined) {
      databaseBytes = String(result.rows[0].bytes);
      measurementAvailable = true;
    }
  } catch {
    measurementAvailable = false;
  }
  const referenced = await sql<{
    count: string;
    total_bytes: string;
    unique_count: string;
    unique_bytes: string;
  }>`
    select
      count(*)::text as count,
      coalesce(sum(b.size_bytes), 0)::text as total_bytes,
      (select count(distinct b2.sha256)::text from capture c2 join blob b2 on b2.sha256 = c2.body_hash) as unique_count,
      coalesce((select sum(x.size_bytes)::text from (
        select distinct b2.sha256, b2.size_bytes from capture c2 join blob b2 on b2.sha256 = c2.body_hash
      ) x), '0') as unique_bytes
    from capture c join blob b on b.sha256 = c.body_hash
  `.execute(session.db);
  const refRow = referenced.rows[0];
  const storageKeys = await sql<{ storage_key: string }>`
    select distinct b.storage_key
    from capture c join blob b on b.sha256 = c.body_hash
  `.execute(session.db);
  const referencedKeys = new Set(storageKeys.rows.map((row) => row.storage_key));
  const entries = await readdir(verified.root);
  let flatBinCount = 0;
  let flatBinBytes = 0n;
  let unreferencedBodyCount = 0;
  for (const entry of entries) {
    if (!isBinaryName(entry)) continue;
    const info = await lstat(path.join(verified.root, entry));
    if (!info.isFile() || info.isSymbolicLink()) continue;
    flatBinCount += 1;
    flatBinBytes += BigInt(info.size);
    if (!referencedKeys.has(entry)) unreferencedBodyCount += 1;
  }
  let missingReferenceCount = 0;
  for (const key of referencedKeys) {
    try {
      const info = await lstat(path.join(verified.root, key));
      if (!info.isFile() || info.isSymbolicLink()) missingReferenceCount += 1;
    } catch {
      missingReferenceCount += 1;
    }
  }
  const growth = await sql<{ local_date: string; capture_count: string; referenced_bytes: string }>`
    select coalesce(to_char(r.local_date, 'YYYY-MM-DD'), 'unknown') as local_date,
           count(*)::text as capture_count,
           coalesce(sum(b.size_bytes), 0)::text as referenced_bytes
    from capture c
    join run r on r.id = c.run_id
    left join blob b on b.sha256 = c.body_hash
    group by 1
    order by 1
  `.execute(session.db);
  const available = await filesystemAvailableBytes(verified.root);
  return {
    ledgerId: session.ledgerId,
    ledgerIdMatched: verified.manifest.ledgerId === session.ledgerId,
    storeId: verified.manifest.storeId,
    database: { measuredBytes: databaseBytes, measurementAvailable },
    captures: {
      referencedCount: Number(refRow?.count ?? 0),
      referencedBytes: String(refRow?.total_bytes ?? '0'),
      uniqueHashCount: Number(refRow?.unique_count ?? 0),
      uniqueHashBytes: String(refRow?.unique_bytes ?? '0'),
    },
    physical: {
      flatBinCount,
      flatBinBytes: flatBinBytes.toString(),
      missingReferenceCount,
      unreferencedBodyCount,
      availableBytes: available === null ? null : available.toString(),
    },
    growthByDate: growth.rows.map((row) => ({
      localDate: row.local_date,
      captureCount: Number(row.capture_count),
      referencedBytes: String(row.referenced_bytes),
    })),
    verification: 'metadata_only',
  };
}

export interface CaptureBodyInspection {
  physicalClassification: string;
  scriptCount: number;
  scriptTypes: string[];
  authoritativePaths: Record<string, InspectionScalar>;
  selectedDiagnostics: Record<string, InspectionScalar>;
  issues: InspectionIssue[];
}

export interface CaptureInspectionReport extends CaptureBodyInspection {
  ledgerId: string;
  captureId: string;
  sourceKey: string;
  scopeId: string;
  runId: string;
  localDate: string | null;
  requestKey: string;
  expectedInManifest: boolean;
  status: number;
  fetchedAt: string;
  verifiedAt: string;
  sizeBytes: string;
  bodyHash: string;
  storageKey: string;
  evidenceStatus: string;
}

export function inspectCaptureBytes(input: {
  sourceKey: string;
  requestKey: string;
  expectedRequest: Readonly<Record<string, unknown>> | null;
  bytes: Uint8Array | null;
}): CaptureBodyInspection {
  let doc: InertDocument;
  try {
    if (!input.bytes) throw new Error('EVIDENCE_UNAVAILABLE');
    const source = findSource(input.sourceKey);
    const intl = source !== undefined && source.market !== 'us-online' && source.market !== 'ru-moscow';
    if (intl) {
      const normalized = normalizeIntlBytes(input.bytes);
      if (normalized.error) throw new HtmlDocumentError(normalized.error, 'HTML document has an unsupported charset');
      doc = parseInertHtml(normalized.bytes);
    } else {
      doc = parseInertHtml(input.bytes);
    }
  } catch (error) {
    const code = error instanceof HtmlDocumentError ? error.code
      : error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message
      : 'INVALID_BODY';
    return {
      physicalClassification: code,
      scriptCount: 0,
      scriptTypes: [],
      authoritativePaths: {},
      selectedDiagnostics: {},
      issues: [{ code, locator: 'document' }],
    };
  }
  const scriptTypes = [...new Set(
    doc.scripts.map((s) => (s.type ?? '').split(';', 1)[0]!.trim().toLowerCase()).filter(Boolean),
  )].sort();
  const denial = screenInertDenial(doc);
  const frameIssues: InspectionIssue[] = denial ? [{ code: denial, locator: 'document' }] : [];
  const inspector = findSource(input.sourceKey)?.inspectCapture ?? inspectCaptureGeneric;
  const result = inspector({ doc, requestKey: input.requestKey, expectedRequest: input.expectedRequest });
  return {
    physicalClassification: 'OK',
    scriptCount: doc.scripts.length,
    scriptTypes,
    authoritativePaths: sanitizeInspectionRecord(result.authoritativePaths),
    selectedDiagnostics: sanitizeInspectionRecord(result.selectedDiagnostics),
    issues: [...frameIssues, ...sanitizeInspectionIssues(result.issues)],
  };
}

export async function inspectCaptureById(
  session: WriterSession,
  ctx: DailyContext,
  input: { captureId: string },
): Promise<CaptureInspectionReport> {
  if (!/^[1-9]\d{0,18}$/.test(input.captureId) || BigInt(input.captureId) > 9223372036854775807n) {
    throw new DailyError('INVALID_USAGE', '--capture-id must be a canonical positive decimal bigint ID');
  }
  const verifiedRoot = await verifyLiveEvidenceRoot(session, ctx, {
    probe: false,
    requireReferencedBody: false,
  });
  const row = await session.db
    .selectFrom('capture as c')
    .innerJoin('blob as b', 'b.sha256', 'c.body_hash')
    .innerJoin('run as r', 'r.id', 'c.run_id')
    .innerJoin('scope as s', 's.id', 'r.scope_id')
    .innerJoin('source as src', 'src.id', 's.source_id')
    .select([
      'c.id',
      'c.run_id',
      'c.request_key',
      'c.fetched_at',
      'c.verified_at',
      'c.status',
      'c.redacted_url',
      'c.headers_safe',
      'c.body_hash',
      'b.storage_key',
      'b.size_bytes',
      'r.local_date',
      'r.manifest',
      'src.key as sourceKey',
      's.id as scopeId',
    ])
    .where('c.id', '=', input.captureId)
    .executeTakeFirst();
  if (!row || !row.body_hash) throw new DailyError('NOT_FOUND', `capture not found: ${input.captureId}`);
  const manifest = asRecord(row.manifest);
  const expectedRequests = Array.isArray(manifest?.expectedRequests) ? manifest.expectedRequests : [];
  const expectedRequest = expectedRequests.map(asRecord).find((item) => item?.key === row.request_key) ?? null;
  const expectedInManifest = expectedRequest !== null;
  let bytes: Uint8Array | null = null;
  let evidenceStatus = 'ok';
  try {
    bytes = await readVerifiedEvidence(
      verifiedRoot.root,
      row.storage_key,
      row.body_hash,
      String(row.size_bytes),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    evidenceStatus = message.split(':', 1)[0] ?? 'EVIDENCE_CORRUPT';
  }
  const body = inspectCaptureBytes({
    sourceKey: row.sourceKey,
    requestKey: row.request_key,
    expectedRequest,
    bytes,
  });
  return {
    ledgerId: session.ledgerId,
    captureId: row.id,
    sourceKey: row.sourceKey,
    scopeId: row.scopeId,
    runId: row.run_id,
    localDate: row.local_date,
    requestKey: row.request_key,
    expectedInManifest,
    status: Number(row.status),
    fetchedAt: new Date(row.fetched_at).toISOString(),
    verifiedAt: new Date(row.verified_at).toISOString(),
    physicalClassification: body.physicalClassification,
    sizeBytes: String(row.size_bytes),
    bodyHash: row.body_hash,
    storageKey: row.storage_key,
    evidenceStatus,
    scriptCount: body.scriptCount,
    scriptTypes: body.scriptTypes,
    authoritativePaths: body.authoritativePaths,
    selectedDiagnostics: body.selectedDiagnostics,
    issues: body.issues,
  };
}
