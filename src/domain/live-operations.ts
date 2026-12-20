import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import type { DailyContext } from './daily-clock.js';
import { DailyError } from './errors.js';
import { filesystemAvailableBytes, readVerifiedEvidence } from './evidence.js';
import { verifyLiveEvidenceRoot } from './live-evidence.js';
import { parseInertHtml, screenInertDenial } from '../sources/html-document.js';
import { readRegardRegionEvidence } from '../sources/regard/daily-adapter.js';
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

export interface CaptureInspectionReport {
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
  physicalClassification: string;
  sizeBytes: string;
  bodyHash: string;
  storageKey: string;
  evidenceStatus: string;
  scriptCount: number;
  scriptTypes: string[];
  authoritativePaths: {
    regardProductJsonLd: boolean;
    regardProductCount: number | null;
    citilinkNextData: boolean;
    citilinkProductBase: boolean;
    citilinkCity: boolean;
  };
  selectedDiagnostics: {
    productId: string | null;
    selectedCityId: string | null;
    selectedCityName: string | null;
    productPriceCurrentPresent: boolean | null;
    regionStatus: string | null;
  };
  issues: Array<{ code: string; locator: string }>;
}

function boundedScalar(value: unknown, max = 128): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).normalize('NFKC').trim();
  if (!text || text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return null;
  return text;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
  const manifest = record(row.manifest);
  const expectedRequests = Array.isArray(manifest?.expectedRequests) ? manifest.expectedRequests : [];
  const expectedInManifest = expectedRequests.some(
    (request) => record(request)?.key === row.request_key,
  );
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
  let doc;
  let physicalClassification = 'OK';
  try {
    if (!bytes) throw new Error('EVIDENCE_UNAVAILABLE');
    doc = parseInertHtml(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    physicalClassification = /^[A-Z][A-Z0-9_]+$/.test(message) ? message : 'INVALID_BODY';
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
      physicalClassification,
      sizeBytes: String(row.size_bytes),
      bodyHash: row.body_hash,
      storageKey: row.storage_key,
      evidenceStatus,
      scriptCount: 0,
      scriptTypes: [],
      authoritativePaths: {
        regardProductJsonLd: false,
        regardProductCount: null,
        citilinkNextData: false,
        citilinkProductBase: false,
        citilinkCity: false,
      },
      selectedDiagnostics: {
        productId: null,
        selectedCityId: null,
        selectedCityName: null,
        productPriceCurrentPresent: null,
        regionStatus: null,
      },
      issues: [{ code: physicalClassification, locator: 'document' }],
    };
  }
  const scriptTypes = [...new Set(doc.scripts.map((script) => (script.type ?? '').split(';', 1)[0]!.trim().toLowerCase()).filter(Boolean))].sort();
  const issues: Array<{ code: string; locator: string }> = [];
  const denial = screenInertDenial(doc);
  if (denial) issues.push({ code: denial, locator: 'document' });
  const isRegard = row.sourceKey === 'regard';
  const isCitilink = row.sourceKey === 'citilink';
  let regardProductCount: number | null = null;
  let productId: string | null = null;
  let selectedCityId: string | null = null;
  let selectedCityName: string | null = null;
  let productPriceCurrentPresent: boolean | null = null;
  let regionStatus: string | null = null;
  let citilinkNextData = false;
  let citilinkProductBase = false;
  let citilinkCity = false;

  if (isRegard) {
    const ld = doc.scripts.filter(
      (script) => (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase() === 'application/ld+json',
    );
    let products = 0;
    for (const script of ld) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(script.text);
      } catch {
        issues.push({ code: 'JSONLD_PARSE_ERROR', locator: 'script[application/ld+json]' });
        continue;
      }
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const entry of value) visit(entry);
          return;
        }
        const obj = record(value);
        if (!obj) return;
        const type = obj['@type'];
        const product = type === 'Product' || (Array.isArray(type) && type.includes('Product'));
        if (product) {
          products += 1;
          const sku = boundedScalar(obj.sku, 32);
          if (sku && (productId === null || productId === sku)) productId = sku;
        }
        if (Object.hasOwn(obj, '@graph')) visit(obj['@graph']);
      };
      visit(parsed);
    }
    regardProductCount = products;
    if (products === 0) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'jsonld:Product' });
    const region = readRegardRegionEvidence(doc);
    if (region.verified) {
      regionStatus = 'verified';
      selectedCityId = region.townId;
      selectedCityName = region.townName;
    } else {
      regionStatus = 'REGION_EVIDENCE_UNVERIFIED';
    }
  } else if (isCitilink) {
    const nextScripts = doc.scripts.filter((script) => script.id === '__NEXT_DATA__');
    citilinkNextData = nextScripts.length === 1;
    if (nextScripts.length > 1) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__ duplicate' });
    if (!citilinkNextData) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__' });
    const script = nextScripts[0];
    if (script) {
      try {
        const parsed = JSON.parse(script.text) as unknown;
        const initialState = record(record(record(parsed)?.props)?.initialState);
        const city = record(
          record(record(record(initialState?.layoutMain)?.cityList)?.payload)?.city,
        );
        const productBase = record(
          record(record(record(record(initialState?.productPage)?.productHeader)?.payload)?.productBase),
        );
        citilinkProductBase = productBase !== null;
        citilinkCity = city !== null;
        if (productBase) {
          productId = boundedScalar(productBase.id, 32);
          const price = record(productBase.price);
          productPriceCurrentPresent = price ? Object.hasOwn(price, 'current') : false;
        }
        if (city) {
          selectedCityId = boundedScalar(city.id ?? city.spaceId, 32);
          selectedCityName = boundedScalar(city.name, 128);
          regionStatus =
            selectedCityId === 'msk_cl' && selectedCityName === 'Москва' ? 'verified' : 'invalid';
        }
        if (!productBase) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'props.initialState.productPage.productHeader.payload.productBase' });
        if (!city) issues.push({ code: 'REGION_EVIDENCE_MISSING', locator: 'props.initialState.layoutMain.cityList.payload.city' });
      } catch {
        issues.push({ code: 'NEXT_DATA_PARSE_ERROR', locator: 'script#__NEXT_DATA__' });
      }
    }
  } else {
    const expectedRequest = expectedRequests
      .map((item) => record(item))
      .find((item) => item?.key === row.request_key);
    productId = boundedScalar(expectedRequest?.productId, 128);
    productPriceCurrentPresent = null;
    regionStatus = null;
  }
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
    physicalClassification,
    sizeBytes: String(row.size_bytes),
    bodyHash: row.body_hash,
    storageKey: row.storage_key,
    evidenceStatus,
    scriptCount: doc.scripts.length,
    scriptTypes,
    authoritativePaths: {
      regardProductJsonLd: isRegard && regardProductCount !== null && regardProductCount > 0,
      regardProductCount,
      citilinkNextData,
      citilinkProductBase,
      citilinkCity,
    },
    selectedDiagnostics: {
      productId,
      selectedCityId,
      selectedCityName,
      productPriceCurrentPresent,
      regionStatus,
    },
    issues,
  };
}
