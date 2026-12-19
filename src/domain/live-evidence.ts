import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import type { DailyContext } from './daily-clock.js';
import { DailyError } from './errors.js';
import {
  filesystemAvailableBytes,
  readVerifiedEvidence,
  syncDirectory,
} from './evidence.js';
import { getLedgerIdentity } from './profile-guard.js';
import type { SafetyPolicy } from './reviewed-config.js';
import type { WriterSession } from './writer-session.js';

export const EVIDENCE_MANIFEST_NAME = '.ledger-evidence.json';
const STORE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface EvidenceRootManifest {
  format: 1;
  ledgerId: string;
  storeId: string;
  hash: 'sha256';
  layout: 'flat-v1';
}

export interface EvidenceBinding {
  format: 1;
  ledgerId: string;
  storeId: string;
}

export function assertDedicatedLiveEvidenceRoot(rawDir: string): string {
  if (typeof rawDir !== 'string' || rawDir.trim().length === 0) {
    throw new DailyError('EVIDENCE_DIR_REQUIRED', 'explicit GPU_LEDGER_EVIDENCE_DIR is required');
  }
  if (!path.isAbsolute(rawDir)) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root must be an explicit absolute path');
  }
  const root = path.resolve(rawDir);
  const repo = path.resolve('.');
  const forbidden = ['fixtures', 'src', 'db', 'scripts', 'tests', 'docs', '.local'].map((entry) =>
    path.join(repo, entry),
  );
  if (root === repo || forbidden.some((entry) => root === entry || root.startsWith(`${entry}${path.sep}`))) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root must be outside repository/fixture artifacts');
  }
  return root;
}

async function assertPrivateOwnedRoot(root: string): Promise<void> {
  let info;
  try {
    info = await lstat(root);
  } catch {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root does not exist');
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root must be a real directory, not a symlink');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root must not grant group/other access');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid !== null && info.uid !== uid) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root must be owned by the operator');
  }
}

function validateManifest(value: unknown): EvidenceRootManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest is not an object');
  }
  const record = value as Record<string, unknown>;
  if (
    record.format !== 1 ||
    typeof record.ledgerId !== 'string' ||
    record.ledgerId.trim().length === 0 ||
    typeof record.storeId !== 'string' ||
    !STORE_ID_RE.test(record.storeId) ||
    record.hash !== 'sha256' ||
    record.layout !== 'flat-v1'
  ) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest format or identity is invalid');
  }
  return {
    format: 1,
    ledgerId: record.ledgerId,
    storeId: record.storeId,
    hash: 'sha256',
    layout: 'flat-v1',
  };
}

async function readRootManifest(root: string): Promise<EvidenceRootManifest | null> {
  const manifestPath = path.join(root, EVIDENCE_MANIFEST_NAME);
  let info;
  try {
    info = await lstat(manifestPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return null;
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest cannot be inspected');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest must be a regular file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown;
  } catch {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest is not readable JSON');
  }
  return validateManifest(parsed);
}

async function writeManifestExclusive(root: string, manifest: EvidenceRootManifest): Promise<void> {
  const target = path.join(root, EVIDENCE_MANIFEST_NAME);
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(manifest)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(root);
}

async function probeRoot(root: string): Promise<void> {
  const probe = path.join(root, `.probe-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(probe, 'wx', 0o600);
    await handle.writeFile(Buffer.from([0]));
    await handle.sync();
  } catch {
    if (handle) await handle.close().catch(() => {});
    await unlink(probe).catch(() => {});
    throw new DailyError('EVIDENCE_IO_ERROR', 'live evidence root write/sync probe failed');
  }
  await handle.close();
  try {
    await unlink(probe);
    await syncDirectory(root);
  } catch {
    throw new DailyError('EVIDENCE_IO_ERROR', 'live evidence root remove probe failed');
  }
}

function parseDetailBinding(detail: unknown, expectedLedgerId: string): EvidenceBinding {
  const record = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : null;
  if (
    !record ||
    record.format !== 1 ||
    typeof record.ledgerId !== 'string' ||
    record.ledgerId !== expectedLedgerId ||
    typeof record.storeId !== 'string' ||
    !STORE_ID_RE.test(record.storeId)
  ) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'ledger evidence_init binding is malformed or foreign');
  }
  return { format: 1, ledgerId: record.ledgerId, storeId: record.storeId };
}

export interface EvidenceInitResult {
  status: 'initialized' | 'already_initialized';
  ledgerId: string;
  storeId: string;
  format: 1;
  decisionId: string | null;
}

export async function initializeLiveEvidenceRoot(
  session: WriterSession,
  ctx: DailyContext,
  input: { actor: string; reason: string },
): Promise<EvidenceInitResult> {
  const actor = input.actor?.trim();
  const reason = input.reason?.trim();
  if (!actor) throw new DailyError('INVALID_USAGE', '--actor must be non-empty');
  if (!reason) throw new DailyError('INVALID_USAGE', '--reason must be non-empty');
  const root = assertDedicatedLiveEvidenceRoot(ctx.evidenceDir ?? '');
  const now = await ctx.clock.wall();
  return session.transaction(async (trx) => {
    const identity = await getLedgerIdentity(trx);
    if (identity.profile !== 'live') {
      throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected 'live'`);
    }
    if (identity.ledgerId !== session.ledgerId) {
      throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'writer session ledger identity mismatch');
    }
    const existing = await trx
      .selectFrom('ledger_decision')
      .select(['id', 'detail'])
      .where('action', '=', 'evidence_init')
      .executeTakeFirst();
    if (existing) {
      const binding = parseDetailBinding(existing.detail, identity.ledgerId);
      await assertPrivateOwnedRoot(root);
      const manifest = await readRootManifest(root);
      if (
        !manifest ||
        manifest.ledgerId !== identity.ledgerId ||
        manifest.storeId !== binding.storeId
      ) {
        throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'configured root does not match existing evidence binding');
      }
      await probeRoot(root);
      return {
        status: 'already_initialized' as const,
        ledgerId: identity.ledgerId,
        storeId: binding.storeId,
        format: 1 as const,
        decisionId: existing.id,
      };
    }

    const history = await sql<{ used: boolean }>`
      select (exists(select 1 from run) or exists(select 1 from capture) or exists(select 1 from dispatch_event)) as used
    `.execute(trx);
    if (history.rows[0]?.used === true) {
      throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'cannot initialize a new evidence root after ledger history exists');
    }

    let storeId: string;
    let manifest: EvidenceRootManifest | null = null;
    let exists = true;
    try {
      await lstat(root);
    } catch {
      exists = false;
    }
    if (exists) {
      await assertPrivateOwnedRoot(root);
      const entries = await readdir(root);
      let foundManifest: EvidenceRootManifest | null;
      try {
        foundManifest = await readRootManifest(root);
      } catch (error) {
        if (error instanceof DailyError && error.code === 'EVIDENCE_ROOT_MISMATCH') throw error;
        throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest is unreadable');
      }
      if (entries.length === 0) {
        manifest = null;
      } else if (entries.length === 1 && entries[0] === EVIDENCE_MANIFEST_NAME && foundManifest) {
        manifest = foundManifest;
      } else {
        throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'unbound live evidence root is not empty');
      }
      if (manifest) {
        if (manifest.ledgerId !== identity.ledgerId) {
          throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'evidence manifest belongs to a foreign ledger');
        }
        storeId = manifest.storeId;
      } else {
        storeId = randomUUID();
        manifest = {
          format: 1,
          ledgerId: identity.ledgerId,
          storeId,
          hash: 'sha256',
          layout: 'flat-v1',
        };
        await writeManifestExclusive(root, manifest);
      }
    } else {
      try {
        await mkdir(root, { mode: 0o700 });
      } catch {
        throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'cannot create dedicated live evidence root');
      }
      await assertPrivateOwnedRoot(root);
      storeId = randomUUID();
      manifest = {
        format: 1,
        ledgerId: identity.ledgerId,
        storeId,
        hash: 'sha256',
        layout: 'flat-v1',
      };
      await writeManifestExclusive(root, manifest);
    }
    await probeRoot(root);
    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'evidence_init',
        actor,
        reason,
        decided_at: now,
        source_id: null,
        enrollment_id: null,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: { format: 1, ledgerId: identity.ledgerId, storeId },
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      status: 'initialized' as const,
      ledgerId: identity.ledgerId,
      storeId,
      format: 1 as const,
      decisionId: decision.id,
    };
  });
}

export interface VerifiedLiveEvidenceRoot {
  root: string;
  manifest: EvidenceRootManifest;
}

export async function verifyLiveEvidenceRoot(
  session: WriterSession,
  ctx: DailyContext,
  options: { requireReferencedBody?: boolean; probe?: boolean } = {},
): Promise<VerifiedLiveEvidenceRoot> {
  if (ctx.profile !== 'live') {
    throw new DailyError('WRONG_PROFILE', 'live evidence binding is required only for live profile');
  }
  const root = assertDedicatedLiveEvidenceRoot(ctx.evidenceDir ?? '');
  const identity = await getLedgerIdentity(session.db);
  if (identity.profile !== 'live' || identity.ledgerId !== session.ledgerId) {
    throw new DailyError('WRONG_PROFILE', 'live writer identity mismatch during evidence validation');
  }
  const decision = await session.db
    .selectFrom('ledger_decision')
    .select(['detail'])
    .where('action', '=', 'evidence_init')
    .executeTakeFirst();
  if (!decision) throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live ledger has no evidence_init binding');
  const binding = parseDetailBinding(decision.detail, identity.ledgerId);
  await assertPrivateOwnedRoot(root);
  const manifest = await readRootManifest(root);
  if (
    !manifest ||
    manifest.ledgerId !== identity.ledgerId ||
    manifest.storeId !== binding.storeId
  ) {
    throw new DailyError('EVIDENCE_ROOT_MISMATCH', 'live evidence root manifest does not match ledger binding');
  }
  if (options.probe !== false) await probeRoot(root);
  if (options.requireReferencedBody !== false) {
    const reference = await sql<{
      body_hash: string;
      storage_key: string;
      size_bytes: string;
    }>`
      select c.body_hash, b.storage_key, b.size_bytes::text as size_bytes
      from capture c join blob b on b.sha256 = c.body_hash
      where c.body_hash is not null
      order by c.id limit 1
    `.execute(session.db);
    const row = reference.rows[0];
    if (row) {
      await readVerifiedEvidence(root, row.storage_key, row.body_hash, String(row.size_bytes));
    }
  }
  return { root, manifest };
}

export async function assertLiveStorageHeadroom(
  root: string,
  policy: Pick<SafetyPolicy, 'maxResponseBytes'>,
  outstandingPages: number,
): Promise<{ requiredBytes: string; availableBytes: string }> {
  const pages = Math.max(0, Math.trunc(outstandingPages));
  const required = 64n * 1024n * 1024n + BigInt(pages + 1) * BigInt(policy.maxResponseBytes);
  const available = await filesystemAvailableBytes(root);
  if (available === null) {
    throw new DailyError('STORAGE_HEADROOM', 'filesystem available space could not be determined');
  }
  if (available < required) {
    throw new DailyError('STORAGE_HEADROOM', 'live evidence root lacks required conservative headroom', {
      requiredBytes: required.toString(),
      availableBytes: available.toString(),
    });
  }
  return { requiredBytes: required.toString(), availableBytes: available.toString() };
}
