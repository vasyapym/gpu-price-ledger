import type { Tx } from './executor.js';
import { DailyError } from './errors.js';

export async function ensureBlobTx(
  trx: Tx,
  saved: { sha256: string; storageKey: string; sizeBytes: string },
  createdAt: Date,
): Promise<void> {
  const existing = await trx
    .selectFrom('blob')
    .select(['sha256', 'storage_key', 'size_bytes'])
    .where('sha256', '=', saved.sha256)
    .executeTakeFirst();
  if (existing) {
    if (existing.storage_key !== saved.storageKey || String(existing.size_bytes) !== String(saved.sizeBytes)) {
      throw new DailyError(
        'EVIDENCE_METADATA_MISMATCH',
        `blob ${saved.sha256} metadata conflicts with existing archive entry`,
      );
    }
    return;
  }
  await trx
    .insertInto('blob')
    .values({
      sha256: saved.sha256,
      storage_key: saved.storageKey,
      size_bytes: saved.sizeBytes,
      created_at: createdAt,
      retain_until: null,
    })
    .execute();
}
