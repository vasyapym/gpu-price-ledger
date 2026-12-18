import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface SavedEvidence {
  sha256: string;
  sizeBytes: string;
  storageKey: string;
}

/** Content-addressed local evidence store: bytes are keyed by SHA-256 and written atomically. */
export async function saveEvidence(evidenceDir: string, bytes: Uint8Array): Promise<SavedEvidence> {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const storageKey = `${hash}.bin`;
  await mkdir(evidenceDir, { recursive: true });
  const target = path.join(evidenceDir, storageKey);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, target);
  return { sha256: hash, sizeBytes: String(bytes.byteLength), storageKey };
}
