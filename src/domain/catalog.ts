import { createHash } from 'node:crypto';
import { catalogFixtureSchema, type CatalogFixture } from '../contracts.js';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';
import { normalizeMpn } from './identity.js';
import { assertFixtureLedger } from './profile-guard.js';

export interface ResolvedIdentity {
  via: 'board' | 'config';
  boardId: string | null;
  boardSlug: string | null;
  configId: string;
  configSlug: string;
  familySlug: string;
  vendor: string;
  model: string;
  brand: string | null;
  variant: string | null;
  vramMiB: number;
  memoryType: string;
  form: 'desktop' | 'mobile';
}

/** Transaction-reusable strict catalog seed: existing immutable metadata must match exactly. */
export async function seedCatalogTx(db: Executor, input: CatalogFixture): Promise<void> {
  const catalog = catalogFixtureSchema.parse(input);

  for (const family of catalog.families) {
    const existing = await db
      .selectFrom('gpu_family')
      .select(['id', 'vendor', 'model'])
      .where('slug', '=', family.slug)
      .executeTakeFirst();
    if (existing) {
      if (existing.vendor !== family.vendor || existing.model !== family.model) {
        throw new Error(`catalog metadata mismatch for family ${family.slug}`);
      }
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
      .select(['id', 'family_id', 'vram_mib', 'memory_type', 'form'])
      .where('slug', '=', config.slug)
      .executeTakeFirst();
    if (existing) {
      if (
        existing.family_id !== family.id ||
        Number(existing.vram_mib) !== config.vramMiB ||
        existing.memory_type !== config.memoryType ||
        existing.form !== config.form
      ) {
        throw new Error(`catalog metadata mismatch for config ${config.slug}`);
      }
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
      .select(['id', 'config_id', 'brand', 'variant', 'revision'])
      .where('slug', '=', board.slug)
      .executeTakeFirst();
    let boardId: string;
    if (existing) {
      if (
        existing.config_id !== config.id ||
        existing.brand !== board.brand ||
        existing.variant !== board.variant ||
        existing.revision !== board.revision
      ) {
        throw new Error(`catalog metadata mismatch for board ${board.slug}`);
      }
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
        .select(['id', 'board_id'])
        .where('kind', '=', identifier.kind)
        .where('namespace', '=', identifier.namespace)
        .where('value', '=', normalizedValue)
        .executeTakeFirst();
      if (existingIdentifier) {
        if (existingIdentifier.board_id !== boardId) {
          throw new Error(`catalog identifier conflict for ${identifier.namespace}:${normalizedValue}`);
        }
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

/** Fixture entry point: explicitly requires a classified fixture ledger before catalog writes. */
export async function seedCatalog(db: Db, input: CatalogFixture): Promise<void> {
  await assertFixtureLedger(db);
  await db.transaction().execute(async (trx) => {
    await seedCatalogTx(trx, input);
  });
}

export async function resolveBoardByMpn(db: Executor, mpn: string): Promise<ResolvedIdentity | null> {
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
    via: 'board',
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

export async function inspectBinding(
  db: Executor,
  input: { sourceId: string; itemKey: string; identity: ResolvedIdentity },
): Promise<{ bindingId: string | null; conflict: boolean; compatible: boolean }> {
  const existing = await db
    .selectFrom('binding')
    .select(['id', 'config_id', 'board_id'])
    .where('source_id', '=', input.sourceId)
    .where('item_key', '=', input.itemKey)
    .where('superseded_at', 'is', null)
    .executeTakeFirst();
  if (!existing) return { bindingId: null, conflict: false, compatible: false };
  const compatible = existing.config_id === input.identity.configId && existing.board_id === input.identity.boardId;
  return { bindingId: existing.id, conflict: !compatible, compatible };
}

export async function ensureBinding(
  db: Executor,
  input: {
    sourceId: string;
    itemKey: string;
    identity: ResolvedIdentity;
    actor: string;
    reason: string;
  },
): Promise<{ bindingId: string; decision: 'accepted' | 'conflict' }> {
  const existing = await inspectBinding(db, input);
  if (existing.bindingId) {
    return { bindingId: existing.bindingId, decision: existing.compatible ? 'accepted' : 'conflict' };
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

/**
 * Configuration-only resolution: only when title gives a unique exact configuration
 * (family model + VRAM + memory type + form) from the curated catalog; never guesses a board.
 * Daily live watchlists never use this fallback.
 */
export async function resolveConfigByIdentityEvidence(
  db: Executor,
  title: string,
): Promise<ResolvedIdentity | null> {
  const normalizedTitle = title.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const vramMatch = /(\d{1,3})\s*(?:GB|ГБ|GiB)/i.exec(normalizedTitle);
  const memoryMatch = /(GDDR\d[X]?|HBM\d?[A-Z]?)/i.exec(normalizedTitle);
  if (!vramMatch?.[1] || !memoryMatch?.[1]) return null;
  const vramMiB = Number(vramMatch[1]) * 1024;
  if (!Number.isInteger(vramMiB) || vramMiB <= 0) return null;
  const memoryType = memoryMatch[1].toUpperCase();
  const form: 'desktop' | 'mobile' = /\b(laptop|notebook|mobile)\b|ноутбук/i.test(normalizedTitle)
    ? 'mobile'
    : 'desktop';
  if (/\b(cooler|fan|bundle|вентилятор|кулер|комплект)\b/i.test(normalizedTitle)) return null;
  const candidates = await db
    .selectFrom('gpu_config')
    .innerJoin('gpu_family', 'gpu_family.id', 'gpu_config.family_id')
    .select([
      'gpu_config.id as configId',
      'gpu_config.slug as configSlug',
      'gpu_config.vram_mib as vramMiB',
      'gpu_config.memory_type as memoryType',
      'gpu_config.form as form',
      'gpu_family.slug as familySlug',
      'gpu_family.vendor as vendor',
      'gpu_family.model as model',
    ])
    .where('gpu_config.vram_mib', '=', vramMiB)
    .where('gpu_config.memory_type', '=', memoryType)
    .where('gpu_config.form', '=', form)
    .execute();
  const titleLower = normalizedTitle.toLowerCase();
  const matchingFamilies = candidates.filter((row) =>
    titleLower.includes(row.model.normalize('NFKC').toLowerCase()),
  );
  if (matchingFamilies.length !== 1) return null;
  const row = matchingFamilies[0];
  if (!row) return null;
  return {
    via: 'config',
    boardId: null,
    boardSlug: null,
    configId: row.configId,
    configSlug: row.configSlug,
    familySlug: row.familySlug,
    vendor: row.vendor,
    model: row.model,
    brand: null,
    variant: null,
    vramMiB: Number(row.vramMiB),
    memoryType: row.memoryType,
    form: row.form,
  };
}
