import path from 'node:path';
import { sql, type Transaction } from 'kysely';
import { closeDb, createDb, type Database, type Db } from '../../src/db.ts';
import { migrateToLatest } from '../../src/db/migrate.ts';
import type { Condition, Stock, Terms, Tax } from '../../src/domain/adapter.ts';
import { currencyExponent } from '../../src/domain/money.ts';
import { provisionReviewedLedger } from '../../src/domain/daily-ledger.ts';
import { SimulationClock } from '../../src/domain/daily-simulation.ts';
import { ensureListing, ensureSeller, ensureSourceSeller } from '../../src/domain/registry.ts';
import type { MarketConfig } from '../../src/domain/market-config.ts';
import type { MarketKey } from '../../src/markets.ts';
import { loadTestMarketConfig } from './market-config.ts';
import { LEDGER_TEST_KEYS } from './us-fixtures.ts';
import { runWithWriterSession } from '../../src/domain/writer-session.ts';
import { createFixtureDatabase, type DatabaseTarget } from '../../scripts/lib/embedded-db.ts';

export interface ProjectionMarketFixture {
  target: DatabaseTarget;
  db: Db;
  config: MarketConfig;
  marketKey: MarketKey;
  cleanup(): Promise<void>;
}

export async function createLiveMarketFixture(
  marketKey: MarketKey,
): Promise<ProjectionMarketFixture> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadTestMarketConfig(
      marketKey,
      marketKey === 'ru-moscow'
        ? ['regard', 'citilink']
        : marketKey === 'us-online'
          ? LEDGER_TEST_KEYS
          : marketKey === 'tw-online'
            ? ['sinya']
            : marketKey === 'kr-online'
              ? ['compuzone']
              : ['pckoubou', 'dospara'],
    );
    const clock = new SimulationClock('2026-12-20T15:00:00.000Z');
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(
          session,
          { profile: 'live', clock, config },
          { actor: 'test', reason: `live ${marketKey} projection fixture` },
        ),
    );
    if (opened.busy) throw new Error('unexpected busy during projection fixture provision');
    return {
      target,
      db,
      config,
      marketKey,
      async cleanup() {
        await closeDb(db);
        await target.stop();
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop();
    throw error;
  }
}

/** Disposable-fixture only: disable DB triggers inside one transaction to arrange historical slots. */
export async function withFixtureTriggersDisabled<T>(
  db: Db,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    return fn(trx);
  });
}

export interface SlotOfferInput {
  productId?: string;
  boardSlug?: string;
  priceMinor?: string | null;
  currency?: string | null;
  tax?: Tax;
  condition?: Condition;
  terms?: Terms;
  stock?: Stock;
  shippingMinor?: string | null;
  verifiedAt?: string;
  url?: string;
  sellerKey?: string;
  sellerName?: string;
  regionEvidence?: string;
  regionStatus?: string;
  attrs?: Record<string, string>;
  mpn?: string;
  itemKey?: string;
  listingKey?: string;
}

export interface InsertSlotInput {
  sourceKey: string;
  scheduledFor: string;
  localDate?: string;
  publishedAt?: string;
  verifiedAt?: string;
  attempt?: number;
  status?: 'published' | 'failed';
  offers?: SlotOfferInput[];
}

export interface InsertedSlot {
  sourceKey: string;
  runId: string;
  enrollmentId: string;
  interpretationId: string | null;
  publicationId: string | null;
  stageIds: string[];
  observationIds: string[];
}

function localDateFor(instant: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(instant));
  const part = (name: string) => parts.find((item) => item.type === name)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function decimalFromMinor(minor: string | null, currency: string): string | null {
  if (minor === null) return null;
  const exponent = currencyExponent(currency);
  if (exponent === 0) return BigInt(minor).toString();
  const padded = minor.padStart(exponent + 1, '0');
  return `${padded.slice(0, -exponent)}.${padded.slice(-exponent)}`;
}

function defaultTax(marketKey: MarketKey, sourceKey: string): Tax {
  if (marketKey !== 'us-online') return 'included';
  return sourceKey === 'beachaudio' || sourceKey === 'hssl' ? 'excluded' : 'unknown';
}

export async function insertSlot(
  fixture: ProjectionMarketFixture,
  input: InsertSlotInput,
): Promise<InsertedSlot> {
  if (!Object.hasOwn(fixture.config.sources, input.sourceKey)) {
    throw new Error(`source ${input.sourceKey} is not in reviewed market ${fixture.marketKey}`);
  }
  const sourceConfig = fixture.config.sources[input.sourceKey]!;
  const market = fixture.config.market;
  const source = await fixture.db
    .selectFrom('source')
    .select('id')
    .where('key', '=', input.sourceKey)
    .executeTakeFirstOrThrow();
  const ancestry = await fixture.db
    .selectFrom('scope')
    .innerJoin('market', 'market.id', 'scope.market_id')
    .select(['scope.id as scopeId'])
    .where('scope.source_id', '=', source.id)
    .where('market.key', '=', fixture.marketKey)
    .where('scope.locale', '=', sourceConfig.locale)
    .where('scope.channel', '=', sourceConfig.channel)
    .where('scope.assortment', '=', sourceConfig.assortment)
    .where('scope.boundary_version', '=', sourceConfig.boundaryVersion)
    .executeTakeFirstOrThrow();
  const scopeId = String(ancestry.scopeId);
  const policy = await fixture.db
    .selectFrom('source_policy')
    .select('id')
    .where('source_id', '=', source.id)
    .where('version', '=', sourceConfig.policyVersion)
    .executeTakeFirstOrThrow();
  const policyId = String(policy.id);
  const boundary = fixture.config.boundary(input.sourceKey);
  const localDate = input.localDate ?? localDateFor(input.scheduledFor, market.tz);
  const publishedAt = input.publishedAt ?? input.scheduledFor;
  const verifiedAt = input.verifiedAt ?? publishedAt;
  const status = input.status ?? 'published';
  const startedAt = new Date(new Date(input.scheduledFor).getTime() - 60 * 60 * 1000).toISOString();
  const attempt = input.attempt ?? 1;

  return withFixtureTriggersDisabled(fixture.db, async (trx) => {
    const existingEnrollment = await trx
      .selectFrom('daily_enrollment')
      .select('id')
      .where('scope_id', '=', scopeId)
      .executeTakeFirst();
    let enrollmentId: string;
    if (existingEnrollment) {
      enrollmentId = String(existingEnrollment.id);
    } else {
      const inserted = await trx
        .insertInto('daily_enrollment')
        .values({
          scope_id: scopeId,
          policy_id: policyId,
          starts_on: '2000-01-01',
          ends_before: null,
          timezone: market.tz,
          boundary_digest: boundary.boundaryDigest,
          boundary: boundary.boundary as never,
          adapter_build: boundary.boundary.adapterBuild,
          rules_version: boundary.boundary.rulesVersion,
          catalog_version: boundary.boundary.catalogVersion,
          created_by: 'test-fixture',
          reason: 'projection fixture enrollment',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      enrollmentId = String(inserted.id);
    }

    const manifest = {
      format: boundary.boundary.format,
      boundaryDigest: boundary.boundaryDigest,
      expectedRequests: boundary.boundary.expectedRequests,
      adapterBuild: boundary.boundary.adapterBuild,
      rulesVersion: boundary.boundary.rulesVersion,
      catalogVersion: boundary.boundary.catalogVersion,
      policy: boundary.boundary.policy,
      contextDigest: boundary.boundary.contextDigest,
      timezone: market.tz,
      opensAt: input.scheduledFor,
      closesAt: input.scheduledFor,
      retryOfRunId: null,
      ...(boundary.boundary.acquisitionContractDigest
        ? { acquisitionContractDigest: boundary.boundary.acquisitionContractDigest }
        : {}),
      ...(boundary.boundary.interpretationContractDigest
        ? { interpretationContractDigest: boundary.boundary.interpretationContractDigest }
        : {}),
    };
    const insertedRun = await trx
      .insertInto('run')
      .values({
        scope_id: scopeId,
        scheduled_for: new Date(input.scheduledFor),
        attempt,
        policy_id: policyId,
        status: status === 'failed' ? 'failed' : 'completed',
        started_at: new Date(startedAt),
        finished_at: new Date(publishedAt),
        manifest: manifest as never,
        stats: {},
        acquisition_origin: 'live_http',
        enrollment_id: enrollmentId,
        local_date: localDate,
        acquisition_completed_at: status === 'failed' ? null : new Date(publishedAt),
        reason_code: status === 'failed' ? 'HTTP_ERROR' : 'PUBLISHED',
        retryable: false,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const runId = String(insertedRun.id);
    if (status === 'failed') {
      return {
        sourceKey: input.sourceKey,
        runId,
        enrollmentId,
        interpretationId: null,
        publicationId: null,
        stageIds: [],
        observationIds: [],
      };
    }

    const interpretation = await trx
      .insertInto('interpretation')
      .values({
        run_id: runId,
        scope_id: scopeId,
        scheduled_for: new Date(input.scheduledFor),
        adapter_build: boundary.boundary.adapterBuild,
        rules_version: boundary.boundary.rulesVersion,
        catalog_version: boundary.boundary.catalogVersion,
        policy_id: policyId,
        created_at: new Date(publishedAt),
        state: 'accepted',
        quality_report: {},
        supersedes_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const interpretationId = String(interpretation.id);
    const stageIds: string[] = [];
    const observationIds: string[] = [];
    const offers = input.offers ?? [];
    for (const [index, offer] of offers.entries()) {
      const trackedItem = sourceConfig.items.find(
        (item) =>
          (offer.productId !== undefined && item.productId === offer.productId) ||
          (offer.productId === undefined && offer.boardSlug !== undefined && item.boardSlug === offer.boardSlug),
      );
      if (!trackedItem) {
        throw new Error(
          `offer does not match a reviewed item for ${input.sourceKey}: ${offer.boardSlug ?? offer.productId ?? '?'}`,
        );
      }
      const boardRow = await trx
        .selectFrom('board')
        .innerJoin('gpu_config', 'gpu_config.id', 'board.config_id')
        .select(['board.id as boardId', 'gpu_config.id as configId', 'board.brand', 'board.variant'])
        .where('board.slug', '=', trackedItem.boardSlug)
        .executeTakeFirstOrThrow();
      const catalogBoard = fixture.config.catalog.boards.find(
        (board) => board.slug === trackedItem.boardSlug,
      )!;
      const displayMpn =
        catalogBoard.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global')?.value ??
        sourceConfig.items.find((item) => item.productId === trackedItem.productId)!.mpn;
      const priceMinor = offer.priceMinor === undefined ? '10000' : offer.priceMinor;
      const currency = priceMinor === null ? null : (offer.currency ?? fixture.config.currency);
      const condition = offer.condition ?? 'new';
      const terms = offer.terms ?? 'regular';
      const stock = offer.stock ?? 'in_stock';
      const tax = offer.tax ?? defaultTax(fixture.marketKey, input.sourceKey);
      const shippingMinor = offer.shippingMinor ?? null;
      const candidateSellerKey = offer.sellerKey ?? sourceConfig.sellerKey;
      const candidateSellerName = offer.sellerName ?? sourceConfig.storeName;
      const observationUrl = offer.url ?? trackedItem.url;
      const sellerId = await ensureSeller(trx, {
        sourceKey: input.sourceKey,
        sellerKey: candidateSellerKey,
        sellerName: candidateSellerName,
        homeCountry: market.country,
      });
      const sourceSellerId = await ensureSourceSeller(
        trx,
        String(source.id),
        candidateSellerKey,
        sellerId,
      );
      const listing = await ensureListing(trx, {
        sourceId: String(source.id),
        listingKey: `product:${trackedItem.productId}`,
        sourceSellerId,
        itemKey: trackedItem.productId,
      });
      const candidate = {
        itemKey: offer.itemKey ?? trackedItem.productId,
        listingKey: offer.listingKey ?? `product:${trackedItem.productId}`,
        sellerKey: candidateSellerKey,
        sellerName: candidateSellerName,
        url: observationUrl,
        title: 'Fixture product',
        brand: boardRow.brand,
        mpn: offer.mpn ?? displayMpn,
        attrs: {
          ...(input.sourceKey === 'kns' && offer.regionStatus === undefined
            ? {}
            : { regionStatus: offer.regionStatus ?? 'verified' }),
          ...(offer.attrs ?? {}),
        },
        condition,
        terms,
        tax,
        stock,
        price: decimalFromMinor(priceMinor, currency ?? fixture.config.currency),
        currency,
        shipping: shippingMinor === null ? null : decimalFromMinor(shippingMinor, currency ?? fixture.config.currency),
        regionEvidence:
          offer.regionEvidence ??
          (fixture.marketKey === 'us-online'
            ? 'US-online'
            : fixture.marketKey === 'tw-online'
              ? 'TW-online'
              : fixture.marketKey === 'kr-online'
                ? 'KR-online'
                : fixture.marketKey === 'jp-online'
                  ? 'JP-online'
                  : (market.region ?? '')),
        locator: 'fixture:projection',
      };
      const stage = await trx
        .insertInto('stage')
        .values({
          interpretation_id: interpretationId,
          row_key: `${trackedItem.key}:${candidate.listingKey}:${candidate.sellerKey}:${index}`,
          payload: { candidate } as never,
          decision: 'accepted',
          reasons: JSON.stringify([]),
          binding_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const stageId = String(stage.id);
      stageIds.push(stageId);
      const observation = await trx
        .insertInto('observation')
        .values({
          interpretation_id: interpretationId,
          listing_id: String(listing.listingId),
          stage_id: stageId,
          config_id: String(boardRow.configId),
          board_id: String(boardRow.boardId),
          seller_id: sellerId,
          url: observationUrl,
          verified_at: new Date(offer.verifiedAt ?? verifiedAt),
          source_updated_at: null,
          condition,
          terms,
          stock,
          price_minor: priceMinor,
          currency,
          tax,
          shipping_minor: shippingMinor,
          match_kind: 'board',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      observationIds.push(String(observation.id));
    }
    const insertedPublication = await trx
      .insertInto('publication')
      .values({
        scope_id: scopeId,
        scheduled_for: new Date(input.scheduledFor),
        interpretation_id: interpretationId,
        published_at: new Date(publishedAt),
        superseded_at: null,
        reason: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      sourceKey: input.sourceKey,
      runId,
      enrollmentId,
      interpretationId,
      publicationId: String(insertedPublication.id),
      stageIds,
      observationIds,
    };
  });
}

export async function supersedePublication(
  db: Db,
  publicationId: string,
  supersededAt: string,
): Promise<void> {
  await withFixtureTriggersDisabled(db, async (trx) => {
    await sql`
      update publication
      set superseded_at = ${supersededAt}::timestamptz
      where id = ${publicationId}::bigint
    `.execute(trx);
  });
}
