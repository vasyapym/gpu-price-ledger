import { createHash } from 'node:crypto';
import { catalogFixtureSchema, type CatalogFixture } from '../contracts.js';
import type { Db } from '../db.js';
import { normalizeMpn } from './identity.js';

export interface ResolvedIdentity {
  boardId: string;
  boardSlug: string;
  configId: string;
  configSlug: string;
  familySlug: string;
  vendor: string;
  model: string;
  brand: string;
  variant: string;
  vramMiB: number;
  memoryType: string;
  form: 'desktop' | 'mobile';
}

export async function seedCatalog(db: Db, input: CatalogFixture): Promise<void> {
  const catalog = catalogFixtureSchema.parse(input);

  for (const family of catalog.families) {
    const existing = await db
      .selectFrom('gpu_family')
      .select('id')
      .where('slug', '=', family.slug)
      .executeTakeFirst();
    if (existing) {
      await db
        .updateTable('gpu_family')
        .set({ vendor: family.vendor, model: family.model })
        .where('id', '=', existing.id)
        .execute();
    } else {
      await db
        .insertInto('gpu_family')
        .values({ slug: family.slug, vendor: family.vendor, model: family.model })
        .execute();
    }
  }

  for (const config of catalog.configs) {
    const family = await db
      .selectFrom('gpu_family')
      .select('id')
      .where('slug', '=', config.familySlug)
      .executeTakeFirstOrThrow();
    const existing = await db
      .selectFrom('gpu_config')
      .select('id')
      .where('slug', '=', config.slug)
      .executeTakeFirst();
    if (existing) {
      await db
        .updateTable('gpu_config')
        .set({
          family_id: family.id,
          vram_mib: config.vramMiB,
          memory_type: config.memoryType,
          form: config.form,
        })
        .where('id', '=', existing.id)
        .execute();
    } else {
      await db
        .insertInto('gpu_config')
        .values({
          family_id: family.id,
          vram_mib: config.vramMiB,
          memory_type: config.memoryType,
          form: config.form,
          slug: config.slug,
        })
        .execute();
    }
  }

  for (const board of catalog.boards) {
    const config = await db
      .selectFrom('gpu_config')
      .select('id')
      .where('slug', '=', board.configSlug)
      .executeTakeFirstOrThrow();
    const existing = await db
      .selectFrom('board')
      .select('id')
      .where('slug', '=', board.slug)
      .executeTakeFirst();
    let boardId: string;
    if (existing) {
      await db
        .updateTable('board')
        .set({
          config_id: config.id,
          brand: board.brand,
          variant: board.variant,
          revision: board.revision,
        })
        .where('id', '=', existing.id)
        .execute();
      boardId = existing.id;
    } else {
      const inserted = await db
        .insertInto('board')
        .values({
          config_id: config.id,
          brand: board.brand,
          variant: board.variant,
          revision: board.revision,
          slug: board.slug,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      boardId = inserted.id;
    }

    for (const identifier of board.identifiers) {
      const normalizedValue = identifier.kind === 'mpn' ? normalizeMpn(identifier.value) : identifier.value;
      const existingIdentifier = await db
        .selectFrom('identifier')
        .select('id')
        .where('kind', '=', identifier.kind)
        .where('namespace', '=', identifier.namespace)
        .where('value', '=', normalizedValue)
        .executeTakeFirst();
      if (existingIdentifier) {
        await db
          .updateTable('identifier')
          .set({ board_id: boardId })
          .where('id', '=', existingIdentifier.id)
          .execute();
      } else {
        await db
          .insertInto('identifier')
          .values({
            kind: identifier.kind,
            namespace: identifier.namespace,
            value: normalizedValue,
            board_id: boardId,
          })
          .execute();
      }
    }
  }
}

export async function resolveBoardByMpn(db: Db, mpn: string): Promise<ResolvedIdentity | null> {
  const value = normalizeMpn(mpn);
  const row = await db
    .selectFrom('identifier')
    .innerJoin('board', 'board.id', 'identifier.board_id')
    .innerJoin('gpu_config', 'gpu_config.id', 'board.config_id')
    .innerJoin('gpu_family', 'gpu_family.id', 'gpu_config.family_id')
    .select([
      'board.id as boardId',
      'board.slug as boardSlug',
      'board.brand as brand',
      'board.variant as variant',
      'gpu_config.id as configId',
      'gpu_config.slug as configSlug',
      'gpu_config.vram_mib as vramMiB',
      'gpu_config.memory_type as memoryType',
      'gpu_config.form as form',
      'gpu_family.slug as familySlug',
      'gpu_family.vendor as vendor',
      'gpu_family.model as model',
    ])
    .where('identifier.kind', '=', 'mpn')
    .where('identifier.namespace', '=', 'global')
    .where('identifier.value', '=', value)
    .executeTakeFirst();
  if (!row) return null;
  return {
    boardId: row.boardId,
    boardSlug: row.boardSlug,
    configId: row.configId,
    configSlug: row.configSlug,
    familySlug: row.familySlug,
    vendor: row.vendor,
    model: row.model,
    brand: row.brand,
    variant: row.variant,
    vramMiB: Number(row.vramMiB),
    memoryType: row.memoryType,
    form: row.form,
  };
}

export async function ensureBinding(
  db: Db,
  input: {
    sourceId: string;
    itemKey: string;
    identity: ResolvedIdentity;
    actor: string;
    reason: string;
  },
): Promise<{ bindingId: string; decision: 'accepted' | 'conflict' }> {
  const existing = await db
    .selectFrom('binding')
    .select(['id', 'config_id', 'board_id'])
    .where('source_id', '=', input.sourceId)
    .where('item_key', '=', input.itemKey)
    .where('superseded_at', 'is', null)
    .executeTakeFirst();
  if (existing) {
    if (existing.config_id !== input.identity.configId || existing.board_id !== input.identity.boardId) {
      return { bindingId: existing.id, decision: 'conflict' };
    }
    return { bindingId: existing.id, decision: 'accepted' };
  }
  const fingerprint = createHash('sha256')
    .update(`${input.sourceId}:${input.itemKey}:${input.identity.boardId}`)
    .digest('hex');
  const inserted = await db
    .insertInto('binding')
    .values({
      source_id: input.sourceId,
      item_key: input.itemKey,
      config_id: input.identity.configId,
      board_id: input.identity.boardId,
      fingerprint,
      created_at: new Date(),
      actor: input.actor,
      reason: input.reason,
      superseded_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { bindingId: inserted.id, decision: 'accepted' };
}
