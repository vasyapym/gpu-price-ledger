import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';

export interface SavedEvidence {
  sha256: string;
  sizeBytes: string;
  storageKey: string;
}

const STORAGE_KEY_RE = /^[0-9a-f]{64}\.bin$/;

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertStorageKey(storageKey: string): void {
  if (!STORAGE_KEY_RE.test(storageKey)) {
    throw new Error(`invalid evidence storage key: ${JSON.stringify(storageKey)}`);
  }
}

export function evidencePath(evidenceDir: string, storageKey: string): string {
  assertStorageKey(storageKey);
  const root = path.resolve(evidenceDir);
  const resolved = path.resolve(root, storageKey);
  if (path.dirname(resolved) !== root) throw new Error('evidence storage key escapes root');
  return resolved;
}

/** Content-addressed local evidence store: bytes are keyed by SHA-256 and written atomically. */
export async function saveEvidence(evidenceDir: string, bytes: Uint8Array): Promise<SavedEvidence> {
  const hash = sha256Bytes(bytes);
  const storageKey = `${hash}.bin`;
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const target = evidencePath(evidenceDir, storageKey);
  const tmp = path.join(path.resolve(evidenceDir), `${storageKey}.${randomUUID()}.tmp`);
  const handle = await open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
  try {
    const dirHandle = await open(path.resolve(evidenceDir), 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is not supported on every filesystem.
  }
  return { sha256: hash, sizeBytes: String(bytes.byteLength), storageKey };
}

export async function readVerifiedEvidence(
  evidenceDir: string,
  storageKey: string,
  expectedSha256: string,
  expectedSizeBytes: string,
): Promise<Uint8Array> {
  assertStorageKey(storageKey);
  if (!STORAGE_KEY_RE.test(storageKey) || storageKey.slice(0, 64) !== expectedSha256) {
    throw new Error('EVIDENCE_CORRUPT: storage key does not match hash');
  }
  const target = evidencePath(evidenceDir, storageKey);
  let info;
  try {
    info = await stat(target);
  } catch {
    throw new Error('EVIDENCE_CORRUPT: evidence file missing');
  }
  if (!info.isFile()) throw new Error('EVIDENCE_CORRUPT: evidence is not a regular file');
  if (String(info.size) !== String(expectedSizeBytes)) {
    throw new Error('EVIDENCE_CORRUPT: evidence size mismatch');
  }
  const bytes = await readFile(target);
  if (sha256Bytes(bytes) !== expectedSha256) {
    throw new Error('EVIDENCE_CORRUPT: evidence hash mismatch');
  }
  return bytes;
}
