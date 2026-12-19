import { sql } from 'kysely';
import { syntheticFeedSchema, type SyntheticFeed } from '../contracts.js';
import type { Db } from '../db.js';
import { ensureBinding, resolveBoardByMpn, type ResolvedIdentity } from './catalog.js';
import { saveEvidence } from './evidence.js';
import { parseMoney } from './money.js';
import { ensureListing, ensureMarket, ensurePolicy, ensureScope, ensureSeller, ensureSource, ensureSourceSeller } from './registry.js';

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

  const marketId = await ensureMarket(db, feed.market);
  const sourceId = await ensureSource(db, feed.source);
  const policyId = await ensurePolicy(db, sourceId, {
    version: feed.source.policyVersion,
    rights: feed.source.rights,
    trustClass: feed.source.trustClass,
    reviewedAt: feed.capturedAt,
  });
  const scopeActiveFrom = new Date(Math.min(capturedAt.getTime(), verifiedAt.getTime()));
  const scopeId = await ensureScope(db, sourceId, marketId, {
    locale: feed.scope.locale,
    channel: feed.scope.channel,
    assortment: feed.scope.assortment,
    boundaryVersion: feed.scope.boundaryVersion,
    activeFrom: scopeActiveFrom,
    activeUntil: null,
  });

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
        const sellerId = await ensureSeller(trx, {
          sourceKey: feed.source.key,
          sellerKey: offer.sellerKey,
          sellerName: offer.sellerName,
          homeCountry: feed.market.country,
        });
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
            match_kind: identity.via === 'board' ? 'board' : 'config',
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
