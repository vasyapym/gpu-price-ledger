import { sql } from 'kysely';
import { syntheticFeedSchema, type SyntheticFeed } from '../contracts.js';
import type { Db } from '../db.js';
import { ensureBinding, resolveBoardByMpn, type ResolvedIdentity } from './catalog.js';
import { saveEvidence } from './evidence.js';
import { parseMoney } from './money.js';

export interface IngestOptions {
  rawBytes: Uint8Array;
  evidenceDir: string;
}

export interface IngestResult {
  status: 'published' | 'already_published';
  scopeId: string;
  scheduledFor: string;
  feedSha256: string;
  publicationId: string;
  interpretationId: string;
  runId: string | null;
  offersAccepted: number;
  offersReview: number;
  offersExcluded: number;
}

async function ensureMarket(db: Db, feed: SyntheticFeed): Promise<string> {
  const existing = await db
    .selectFrom('market')
    .select('id')
    .where('key', '=', feed.market.key)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('market')
    .values({
      key: feed.market.key,
      country: feed.market.country,
      region: feed.market.region,
      display_name: feed.market.displayName,
      tz: feed.market.tz,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

async function ensureSource(db: Db, feed: SyntheticFeed): Promise<string> {
  const existing = await db
    .selectFrom('source')
    .select('id')
    .where('key', '=', feed.source.key)
    .executeTakeFirst();
  if (existing) {
    await db
      .updateTable('source')
      .set({
        store_name: feed.source.storeName,
        homepage: feed.source.homepage,
        enabled: feed.source.enabled,
      })
      .where('id', '=', existing.id)
      .execute();
    return existing.id;
  }
  const inserted = await db
    .insertInto('source')
    .values({
      key: feed.source.key,
      store_name: feed.source.storeName,
      homepage: feed.source.homepage,
      enabled: feed.source.enabled,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

async function ensurePolicy(db: Db, sourceId: string, feed: SyntheticFeed): Promise<string> {
  const existing = await db
    .selectFrom('source_policy')
    .select('id')
    .where('source_id', '=', sourceId)
    .where('version', '=', feed.source.policyVersion)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('source_policy')
    .values({
      source_id: sourceId,
      version: feed.source.policyVersion,
      rights: feed.source.rights,
      trust_class: feed.source.trustClass,
      reviewed_at: new Date(feed.capturedAt),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

async function ensureScope(db: Db, sourceId: string, marketId: string, feed: SyntheticFeed): Promise<string> {
  const existing = await db
    .selectFrom('scope')
    .select('id')
    .where('source_id', '=', sourceId)
    .where('market_id', '=', marketId)
    .where('locale', '=', feed.scope.locale)
    .where('channel', '=', feed.scope.channel)
    .where('assortment', '=', feed.scope.assortment)
    .where('boundary_version', '=', feed.scope.boundaryVersion)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('scope')
    .values({
      source_id: sourceId,
      market_id: marketId,
      locale: feed.scope.locale,
      channel: feed.scope.channel,
      assortment: feed.scope.assortment,
      boundary_version: feed.scope.boundaryVersion,
      active_from: new Date(feed.capturedAt),
      active_until: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

async function ensureSeller(db: Db, feed: SyntheticFeed, sellerKey: string, sellerName: string): Promise<string> {
  const key = `${feed.source.key}:${sellerKey}`;
  const existing = await db
    .selectFrom('seller')
    .select('id')
    .where('key', '=', key)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await db
    .insertInto('seller')
    .values({ key, display_name: sellerName, home_country: feed.market.country })
    .returning('id')
    .executeTakeFirstOrThrow();
  return inserted.id;
}

async function ensureSourceSeller(db: Db, sourceId: string, sellerKey: string, sellerId: string): Promise<string> {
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

async function ensureListing(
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

interface EvaluatedOffer {
  decision: 'accepted' | 'review' | 'excluded';
  reasons: string[];
  identity: ResolvedIdentity | null;
  bindingId: string | null;
  priceMinor: string | null;
  shippingMinor: string | null;
}

export async function ingestSyntheticFeed(
  db: Db,
  input: SyntheticFeed,
  options: IngestOptions,
): Promise<IngestResult> {
  const feed = syntheticFeedSchema.parse(input);
  const scheduledFor = new Date(feed.scheduledFor);
  const capturedAt = new Date(feed.capturedAt);
  const verifiedAt = new Date(feed.verifiedAt);
  const saved = await saveEvidence(options.evidenceDir, options.rawBytes);

  const marketId = await ensureMarket(db, feed);
  const sourceId = await ensureSource(db, feed);
  const policyId = await ensurePolicy(db, sourceId, feed);
  const scopeId = await ensureScope(db, sourceId, marketId, feed);

  const existingPublication = await db
    .selectFrom('publication')
    .innerJoin('interpretation', 'interpretation.id', 'publication.interpretation_id')
    .innerJoin('run', 'run.id', 'interpretation.run_id')
    .innerJoin('capture', 'capture.run_id', 'run.id')
    .select(['publication.id as publicationId', 'interpretation.id as interpretationId'])
    .where('publication.scope_id', '=', scopeId)
    .where('publication.scheduled_for', '=', scheduledFor)
    .where('publication.superseded_at', 'is', null)
    .where('capture.request_key', '=', 'synthetic-feed')
    .where('capture.body_hash', '=', saved.sha256)
    .executeTakeFirst();
  if (existingPublication) {
    return {
      status: 'already_published',
      scopeId,
      scheduledFor: feed.scheduledFor,
      feedSha256: saved.sha256,
      publicationId: existingPublication.publicationId,
      interpretationId: existingPublication.interpretationId,
      runId: null,
      offersAccepted: 0,
      offersReview: 0,
      offersExcluded: 0,
    };
  }

  const maxAttempt = await db
    .selectFrom('run')
    .select(sql<number | null>`max(attempt)::int`.as('maxAttempt'))
    .where('scope_id', '=', scopeId)
    .where('scheduled_for', '=', scheduledFor)
    .executeTakeFirst();
  const attempt = Number(maxAttempt?.maxAttempt ?? 0) + 1;

  const txResult = await db.transaction().execute(async (trx) => {
    const run = await trx
      .insertInto('run')
      .values({
        scope_id: scopeId,
        scheduled_for: scheduledFor,
        attempt,
        policy_id: policyId,
        status: 'running',
        started_at: capturedAt,
        finished_at: null,
        manifest: {
          adapterBuild: feed.adapterBuild,
          rulesVersion: feed.rulesVersion,
          catalogVersion: feed.catalogVersion,
          synthetic: true,
          expectedOffers: feed.offers.length,
        },
        stats: {},
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('blob')
      .values({
        sha256: saved.sha256,
        storage_key: saved.storageKey,
        size_bytes: saved.sizeBytes,
        created_at: capturedAt,
        retain_until: null,
      })
      .onConflict((oc) => oc.column('sha256').doNothing())
      .execute();

    const capture = await trx
      .insertInto('capture')
      .values({
        run_id: run.id,
        request_key: 'synthetic-feed',
        fetched_at: capturedAt,
        verified_at: verifiedAt,
        status: 200,
        redacted_url: `synthetic://${feed.source.key}/step2-feed`,
        body_hash: saved.sha256,
        headers_safe: {},
        prior_capture_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const interpretation = await trx
      .insertInto('interpretation')
      .values({
        run_id: run.id,
        scope_id: scopeId,
        scheduled_for: scheduledFor,
        adapter_build: feed.adapterBuild,
        rules_version: feed.rulesVersion,
        catalog_version: feed.catalogVersion,
        policy_id: policyId,
        created_at: capturedAt,
        state: 'building',
        quality_report: {},
        supersedes_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const evaluated: EvaluatedOffer[] = [];
    for (const [index, offer] of feed.offers.entries()) {
      const rowKey = `${offer.listingKey}:${offer.sellerKey}:${offer.condition}:${offer.terms}`;
      let priceMinor: string | null = null;
      let shippingMinor: string | null = null;
      const reasons: string[] = [];
      try {
        priceMinor = parseMoney(offer.price, offer.currency).minor;
        if (offer.shipping !== null) {
          shippingMinor = parseMoney(offer.shipping, offer.currency, { allowZero: true }).minor;
        }
      } catch {
        reasons.push('PRICE_INVALID');
      }
      const identity = await resolveBoardByMpn(trx, offer.mpn);
      let bindingId: string | null = null;
      let decision: EvaluatedOffer['decision'] = 'accepted';
      if (identity === null) {
        reasons.push('IDENTITY_UNRESOLVED');
        decision = 'review';
      } else if (reasons.length > 0) {
        decision = 'review';
      } else {
        const binding = await ensureBinding(trx, {
          sourceId,
          itemKey: offer.itemKey,
          identity,
          actor: 'synthetic-demo',
          reason: `catalog MPN match ${offer.mpn}`,
        });
        bindingId = binding.bindingId;
        if (binding.decision === 'conflict') {
          reasons.push('IDENTITY_BINDING_CONFLICT');
          decision = 'review';
        }
      }

      const stage = await trx
        .insertInto('stage')
        .values({
          interpretation_id: interpretation.id,
          row_key: rowKey,
          payload: { ...offer, rowIndex: index },
          decision,
          reasons,
          binding_id: bindingId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('stage_evidence')
        .values({
          stage_id: stage.id,
          capture_id: capture.id,
          locator: offer.locator,
          field_map: { mpn: offer.mpn, url: offer.url },
        })
        .execute();

      if (decision === 'accepted' && identity) {
        if (priceMinor === null) throw new Error('accepted offer missing price');
        const sellerId = await ensureSeller(trx, feed, offer.sellerKey, offer.sellerName);
        const sourceSellerId = await ensureSourceSeller(trx, sourceId, offer.sellerKey, sellerId);
        const listing = await ensureListing(trx, {
          sourceId,
          listingKey: offer.listingKey,
          sourceSellerId,
          itemKey: offer.itemKey,
        });
        if (listing.conflict) {
          await trx
            .updateTable('stage')
            .set({ decision: 'review', reasons: ['LISTING_KEY_REUSED'] })
            .where('id', '=', stage.id)
            .execute();
          evaluated.push({
            decision: 'review',
            reasons: ['LISTING_KEY_REUSED'],
            identity,
            bindingId,
            priceMinor,
            shippingMinor,
          });
          continue;
        }
        await trx
          .insertInto('observation')
          .values({
            interpretation_id: interpretation.id,
            listing_id: listing.listingId,
            stage_id: stage.id,
            config_id: identity.configId,
            board_id: identity.boardId,
            seller_id: sellerId,
            url: offer.url,
            verified_at: verifiedAt,
            source_updated_at: null,
            condition: offer.condition,
            terms: offer.terms,
            stock: offer.stock,
            price_minor: priceMinor,
            currency: offer.currency,
            tax: offer.tax,
            shipping_minor: shippingMinor,
            match_kind: 'board',
          })
          .execute();
        evaluated.push({ decision: 'accepted', reasons: [], identity, bindingId, priceMinor, shippingMinor });
      } else {
        evaluated.push({ decision, reasons, identity, bindingId, priceMinor, shippingMinor });
      }
    }

    const accepted = evaluated.filter((row) => row.decision === 'accepted').length;
    const review = evaluated.filter((row) => row.decision === 'review').length;
    const excluded = evaluated.filter((row) => row.decision === 'excluded').length;
    const state: 'accepted' | 'quarantined' = accepted > 0 ? 'accepted' : 'quarantined';
    const qualityReport = {
      expectedOffers: feed.offers.length,
      staged: evaluated.length,
      accepted,
      review,
      excluded,
    };
    await trx
      .updateTable('interpretation')
      .set({ state, quality_report: qualityReport })
      .where('id', '=', interpretation.id)
      .execute();
    await trx
      .updateTable('run')
      .set({ status: 'completed', finished_at: capturedAt, stats: qualityReport })
      .where('id', '=', run.id)
      .execute();
    return { runId: run.id, interpretationId: interpretation.id, accepted, review, excluded };
  });

  const publication = await db.transaction().execute(async (trx) => {
    await trx.selectFrom('scope').select('id').where('id', '=', scopeId).forUpdate().executeTakeFirstOrThrow();
    const interp = await trx
      .selectFrom('interpretation')
      .select(['id', 'state'])
      .where('id', '=', txResult.interpretationId)
      .executeTakeFirstOrThrow();
    if (interp.state !== 'accepted') {
      throw new Error(`interpretation ${interp.id} is ${interp.state}; not publishable`);
    }
    const active = await trx
      .selectFrom('publication')
      .select(['id', 'interpretation_id'])
      .where('scope_id', '=', scopeId)
      .where('scheduled_for', '=', scheduledFor)
      .where('superseded_at', 'is', null)
      .executeTakeFirst();
    if (active) {
      if (active.interpretation_id === interp.id) {
        return { publicationId: active.id };
      }
      throw new Error('another active publication exists for this scope/slot; correction mode required');
    }
    const inserted = await trx
      .insertInto('publication')
      .values({
        scope_id: scopeId,
        scheduled_for: scheduledFor,
        interpretation_id: interp.id,
        published_at: capturedAt,
        superseded_at: null,
        reason: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { publicationId: inserted.id };
  });

  return {
    status: 'published',
    scopeId,
    scheduledFor: feed.scheduledFor,
    feedSha256: saved.sha256,
    publicationId: publication.publicationId,
    interpretationId: txResult.interpretationId,
    runId: txResult.runId,
    offersAccepted: txResult.accepted,
    offersReview: txResult.review,
    offersExcluded: txResult.excluded,
  };
}
