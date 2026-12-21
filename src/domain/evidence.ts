import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, stat, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface SavedEvidence {
  sha256: string;
  sizeBytes: string;
  storageKey: string;
}

const STORAGE_KEY_RE = /^[0-9a-f]{64}\.bin$/;
const MAX_EXPECTED_LIVE_BYTES = 4_194_304;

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

export async function syncDirectory(root: string): Promise<void> {
  const dirHandle = await open(path.resolve(root), 'r');
  try {
    await dirHandle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Windows has no directory fsync; tolerate the platform's EPERM/EACCES only there.
    const windowsUnsupportedFsync = process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
    if (
      !code ||
      (!['EINVAL', 'ENOTSUP', 'EBADF', 'ENOSYS', 'EISDIR'].includes(code) &&
        !windowsUnsupportedFsync)
    ) {
      throw new Error('EVIDENCE_IO_ERROR: directory fsync failed');
    }
  } finally {
    await dirHandle.close();
  }
}

async function verifyExistingTarget(target: string, expectedSha256: string, expectedSizeBytes: string): Promise<void> {
  const shaHex = expectedSha256;
  await readVerifiedEvidence(path.dirname(target), `${shaHex}.bin`, expectedSha256, expectedSizeBytes);
}

/**
 * Content-addressed local evidence store: bytes are keyed by SHA-256 and written atomically.
 * Fixture/simulation callers may create their root; live callers pass createRoot:false.
 */
export async function saveEvidence(
  evidenceDir: string,
  bytes: Uint8Array,
  options: { createRoot?: boolean } = {},
): Promise<SavedEvidence> {
  const hash = sha256Bytes(bytes);
  const storageKey = `${hash}.bin`;
  const sizeBytes = String(bytes.byteLength);
  const root = path.resolve(evidenceDir);
  if (options.createRoot === false) {
    let rootInfo;
    try {
      rootInfo = await lstat(root);
    } catch {
      throw new Error('EVIDENCE_MISSING: live evidence root is missing');
    }
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new Error('EVIDENCE_CORRUPT: live evidence root is not a real directory');
    }
  } else {
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  const target = evidencePath(root, storageKey);
  const tmp = path.join(root, `${storageKey}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(tmp, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOSPC' || code === 'EIO') throw new Error('EVIDENCE_IO_ERROR: evidence write failed');
    throw error;
  }
  await handle.close();
  let installed = false;
  try {
    try {
      await link(tmp, target);
      installed = true;
      await unlink(tmp).catch(() => {});
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EEXIST') {
        await verifyExistingTarget(target, hash, sizeBytes);
        await unlink(tmp).catch(() => {});
        installed = true;
      } else if (code && ['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'].includes(code)) {
        try {
          const existing = await lstat(target);
          if (existing) {
            await verifyExistingTarget(target, hash, sizeBytes);
            await unlink(tmp).catch(() => {});
            installed = true;
          }
        } catch (probeError) {
          const probeCode = (probeError as NodeJS.ErrnoException | undefined)?.code;
          if (probeCode !== 'ENOENT') throw probeError;
          await rename(tmp, target);
          installed = true;
        }
      } else {
        throw error;
      }
    }
    if (installed) await syncDirectory(root);
  } catch (error) {
    if (!installed) await unlink(tmp).catch(() => {});
    if (error instanceof Error && error.message.startsWith('EVIDENCE_')) throw error;
    throw new Error('EVIDENCE_IO_ERROR: evidence installation failed');
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return { sha256: hash, sizeBytes, storageKey };
}

export async function readVerifiedEvidence(
  evidenceDir: string,
  storageKey: string,
  expectedSha256: string,
  expectedSizeBytes: string,
): Promise<Uint8Array> {
  assertStorageKey(storageKey);
  if (!/^[0-9a-f]{64}$/.test(expectedSha256) || storageKey.slice(0, 64) !== expectedSha256) {
    throw new Error('EVIDENCE_CORRUPT: storage key does not match hash');
  }
  if (!/^[0-9]+$/.test(expectedSizeBytes)) {
    throw new Error('EVIDENCE_CORRUPT: expected size is not a canonical decimal string');
  }
  const expectedSize = Number(expectedSizeBytes);
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_EXPECTED_LIVE_BYTES) {
    throw new Error('EVIDENCE_CORRUPT: expected size is outside allowed evidence bounds');
  }
  const target = evidencePath(evidenceDir, storageKey);
  let before;
  try {
    before = await lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') throw new Error('EVIDENCE_MISSING: evidence file missing');
    throw new Error('EVIDENCE_IO_ERROR: evidence lstat failed');
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('EVIDENCE_CORRUPT: evidence is not a regular non-symlink file');
  }
  let handle;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    handle = await open(target, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') throw new Error('EVIDENCE_MISSING: evidence file missing');
    if (code === 'ELOOP') throw new Error('EVIDENCE_CORRUPT: evidence path is a symlink');
    throw new Error('EVIDENCE_IO_ERROR: evidence open failed');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('EVIDENCE_CORRUPT: evidence is not a regular file');
    if (String(info.size) !== expectedSizeBytes) throw new Error('EVIDENCE_CORRUPT: evidence size mismatch');
    const buffer = Buffer.alloc(expectedSize);
    let offset = 0;
    while (offset < expectedSize) {
      const read = await handle.read(buffer, offset, expectedSize - offset, null);
      if (read.bytesRead === 0) throw new Error('EVIDENCE_CORRUPT: short evidence read');
      offset += read.bytesRead;
    }
    const extra = Buffer.alloc(1);
    const trailing = await handle.read(extra, 0, 1, null);
    if (trailing.bytesRead !== 0) throw new Error('EVIDENCE_CORRUPT: trailing evidence bytes');
    if (sha256Bytes(buffer) !== expectedSha256) throw new Error('EVIDENCE_CORRUPT: evidence hash mismatch');
    return new Uint8Array(buffer);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('EVIDENCE_')) throw error;
    throw new Error('EVIDENCE_IO_ERROR: evidence read failed');
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function filesystemAvailableBytes(root: string): Promise<bigint | null> {
  try {
    const stats = await statfs(root, { bigint: true });
    return BigInt(stats.bavail) * BigInt(stats.bsize);
  } catch {
    return null;
  }
}

export async function fileStatSafe(target: string): Promise<Awaited<ReturnType<typeof stat>> | null> {
  try {
    return await stat(target);
  } catch {
    return null;
  }
}
