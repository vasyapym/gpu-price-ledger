import type { Db } from '../db.js';

export async function ensureMarket(
  db: Db,
  market: { key: string; country: string; region: string | null; displayName: string; tz: string },
): Promise<string> {
  const existing = await db.selectFrom('market').select('id').where('key', '=', market.key).executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('market')
    .values({
      key: market.key,
      country: market.country,
      region: market.region,
      display_name: market.displayName,
      tz: market.tz,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensureSource(
  db: Db,
  source: { key: string; storeName: string; homepage: string; enabled: boolean },
): Promise<string> {
  const existing = await db.selectFrom('source').select('id').where('key', '=', source.key).executeTakeFirst();
  if (existing) {
    await db
      .updateTable('source')
      .set({ store_name: source.storeName, homepage: source.homepage, enabled: source.enabled })
      .where('id', '=', existing.id)
      .execute();
    return existing.id;
  }
  const inserted = await db
    .insertInto('source')
    .values({
      key: source.key,
      store_name: source.storeName,
      homepage: source.homepage,
      enabled: source.enabled,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensurePolicy(
  db: Db,
  sourceId: string,
  policy: { version: number; rights: string; trustClass: 'A' | 'B' | 'C'; reviewedAt: string | Date },
): Promise<string> {
  const existing = await db
    .selectFrom('source_policy')
    .select('id')
    .where('source_id', '=', sourceId)
    .where('version', '=', policy.version)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('source_policy')
    .values({
      source_id: sourceId,
      version: policy.version,
      rights: policy.rights,
      trust_class: policy.trustClass,
      reviewed_at: new Date(policy.reviewedAt),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensureScope(
  db: Db,
  sourceId: string,
  marketId: string,
  scope: {
    locale: string;
    channel: string;
    assortment: string;
    boundaryVersion: number;
    activeFrom: string | Date;
    activeUntil?: string | Date | null;
  },
): Promise<string> {
  const existing = await db
    .selectFrom('scope')
    .select('id')
    .where('source_id', '=', sourceId)
    .where('market_id', '=', marketId)
    .where('locale', '=', scope.locale)
    .where('channel', '=', scope.channel)
    .where('assortment', '=', scope.assortment)
    .where('boundary_version', '=', scope.boundaryVersion)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('scope')
    .values({
      source_id: sourceId,
      market_id: marketId,
      locale: scope.locale,
      channel: scope.channel,
      assortment: scope.assortment,
      boundary_version: scope.boundaryVersion,
      active_from: new Date(scope.activeFrom),
      active_until: scope.activeUntil === undefined || scope.activeUntil === null ? null : new Date(scope.activeUntil),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensureSeller(
  db: Db,
  input: { sourceKey: string; sellerKey: string; sellerName: string; homeCountry: string | null },
): Promise<string> {
  const key = `${input.sourceKey}:${input.sellerKey}`;
  const existing = await db.selectFrom('seller').select('id').where('key', '=', key).executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('seller')
    .values({ key, display_name: input.sellerName, home_country: input.homeCountry })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensureSourceSeller(
  db: Db,
  sourceId: string,
  sellerKey: string,
  sellerId: string,
): Promise<string> {
  const existing = await db
    .selectFrom('source_seller')
    .select('id')
    .where('source_id', '=', sourceId)
    .where('external_key', '=', sellerKey)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('source_seller')
    .values({ source_id: sourceId, external_key: sellerKey, seller_id: sellerId })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function ensureListing(
  db: Db,
  input: { sourceId: string; listingKey: string; sourceSellerId: string; itemKey: string },
): Promise<{ listingId: string; conflict: boolean }> {
  const existing = await db
    .selectFrom('listing')
    .select(['id', 'item_key'])
    .where('source_id', '=', input.sourceId)
    .where('listing_key', '=', input.listingKey)
    .where('source_seller_id', '=', input.sourceSellerId)
    .where('identity_epoch', '=', 1)
    .executeTakeFirst();
  if (existing) {
    return { listingId: existing.id, conflict: existing.item_key !== input.itemKey };
  }
  const inserted = await db
    .insertInto('listing')
    .values({
      source_id: input.sourceId,
      listing_key: input.listingKey,
      source_seller_id: input.sourceSellerId,
      item_key: input.itemKey,
      identity_epoch: 1,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { listingId: inserted.id, conflict: false };
}
