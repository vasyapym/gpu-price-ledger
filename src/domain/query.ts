import { sql } from 'kysely';
import type { Db } from '../db.js';
import {
  createLiveReadContext,
  createReadContext,
  dataModeNotice,
  resolveReadContext,
  type DataMode,
  type ReadContext,
  type ReadContextLike,
} from './read-context.js';

export interface MarketDto {
  key: string;
  country: string;
  region: string | null;
  displayName: string;
  tz: string;
}

export interface ConfigDto {
  slug: string;
  familySlug: string;
  title: string;
  vramMiB: number;
  memoryType: string;
  form: 'desktop' | 'mobile';
}

export interface OfferDto {
  id: string;
  config: { slug: string; title: string };
  board: { slug: string; brand: string; variant: string } | null;
  market: { key: string; country: string; region: string | null; displayName: string };
  store: { key: string; name: string };
  seller: { key: string; name: string };
  url: string;
  price: { minor: string; currency: string; tax: string };
  shipping: { minor: string; currency: string } | null;
  terms: string;
  condition: string;
  stock: string;
  verifiedAt: string;
  freshUntil: string;
  match: 'config' | 'board';
}

export interface OfferGroupDto {
  currency: string;
  tax: string;
  condition: string;
  terms: string;
  offers: OfferDto[];
}

export interface CoverageDto {
  asOf: string;
  dataMode: DataMode;
  configuredSources: number;
  publishedSources: number;
  freshSources: number;
  eligibleSellers: number;
}

export interface OffersResponseDto {
  asOf: string;
  dataMode: DataMode;
  market: MarketDto;
  comparisonLevel: 'config' | 'board';
  coverage: CoverageDto;
  groups: OfferGroupDto[];
  warnings: string[];
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function configTitle(row: { vendor: string; model: string; vramMib: number; memoryType: string; form: string }): string {
  const gb = row.vramMib % 1024 === 0 ? `${row.vramMib / 1024}GB` : `${row.vramMib}MiB`;
  return `${row.vendor} ${row.model} ${gb} ${row.memoryType} ${row.form === 'desktop' ? 'desktop' : 'mobile'}`;
}

export async function listMarkets(db: Db): Promise<MarketDto[]> {
  const rows = await db
    .selectFrom('market')
    .select(['key', 'country', 'region', 'display_name', 'tz'])
    .orderBy('key')
    .execute();
  return rows.map((row) => ({
    key: row.key,
    country: row.country,
    region: row.region,
    displayName: row.display_name,
    tz: row.tz,
  }));
}

export async function listConfigs(db: Db): Promise<ConfigDto[]> {
  const rows = await db
    .selectFrom('gpu_config')
    .innerJoin('gpu_family', 'gpu_family.id', 'gpu_config.family_id')
    .select([
      'gpu_config.slug',
      'gpu_config.vram_mib',
      'gpu_config.memory_type',
      'gpu_config.form',
      'gpu_family.slug as familySlug',
      'gpu_family.vendor',
      'gpu_family.model',
    ])
    .orderBy('gpu_config.slug')
    .execute();
  return rows.map((row) => ({
    slug: row.slug,
    familySlug: row.familySlug,
    title: configTitle({
      vendor: row.vendor,
      model: row.model,
      vramMib: Number(row.vram_mib),
      memoryType: row.memory_type,
      form: row.form,
    }),
    vramMiB: Number(row.vram_mib),
    memoryType: row.memory_type,
    form: row.form,
  }));
}

export const DEFAULT_FRESHNESS_HOURS = 36;

/**
 * Parameterized current-snapshot relation: one row per scope active at `asOf`,
 * pointing at the latest nonsuperseded accepted publication scheduled at or before `asOf`.
 * No transaction-time reconstruction: published_at/superseded_at are not compared to `asOf`.
 */
function currentSnapshotAt(db: Db, asOf: Date) {
  return db
    .selectFrom('publication as p')
    .innerJoin('interpretation as i', 'i.id', 'p.interpretation_id')
    .innerJoin('scope as s', 's.id', 'p.scope_id')
    .innerJoin('source as src', 'src.id', 's.source_id')
    .select([
      'p.scope_id',
      'p.scheduled_for',
      'p.interpretation_id',
      'p.id as publication_id',
      'p.published_at',
    ])
    .distinctOn('p.scope_id')
    .where('p.superseded_at', 'is', null)
    .where('i.state', '=', 'accepted')
    .where('src.enabled', '=', true)
    .where('p.scheduled_for', '<=', asOf)
    .where('s.active_from', '<=', asOf)
    .where((eb) => eb.or([eb('s.active_until', 'is', null), eb('s.active_until', '>', asOf)]))
    .orderBy('p.scope_id', 'asc')
    .orderBy('p.scheduled_for', 'desc')
    .orderBy('p.id', 'desc');
}

function resolveOffersReadContext(input: {
  readContext?: ReadContext;
  asOf?: string | Date;
  dataMode?: DataMode;
}): ReadContext {
  if (input.readContext) {
    return createReadContext(input.readContext.asOf, input.readContext.dataMode);
  }
  if (input.asOf !== undefined) {
    return createReadContext(input.asOf, input.dataMode ?? 'live');
  }
  if (input.dataMode !== undefined && input.dataMode !== 'live') {
    throw new Error(`missing fixture time: dataMode '${input.dataMode}' requires an explicit asOf instant`);
  }
  return createLiveReadContext();
}

function freshWindowStart(asOf: Date, freshnessHours: number): Date {
  return new Date(asOf.getTime() - freshnessHours * 3600_000);
}

async function computeCoverage(
  db: Db,
  marketKey: string,
  readContext: ReadContext,
  freshnessHours: number,
  freshScope?: { freshSourceKeys: Iterable<string>; eligibleSellerKeys: Iterable<string> },
): Promise<CoverageDto> {
  const asOfDate = readContext.asOf;
  const configuredRow = await db
    .selectFrom('scope as sc')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', marketKey)
    .where('sc.active_from', '<=', asOfDate)
    .where((eb) => eb.or([eb('sc.active_until', 'is', null), eb('sc.active_until', '>', asOfDate)]))
    .executeTakeFirst();

  const publishedRow = await db
    .selectFrom(currentSnapshotAt(db, asOfDate).as('cs'))
    .innerJoin('scope as sc', 'sc.id', 'cs.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', marketKey)
    .executeTakeFirst();

  let freshSources: number;
  let eligibleSellers: number;
  if (freshScope) {
    freshSources = new Set(freshScope.freshSourceKeys).size;
    eligibleSellers = new Set(freshScope.eligibleSellerKeys).size;
  } else {
    const freshRows = await db
      .selectFrom('observation as o')
      .innerJoin(currentSnapshotAt(db, asOfDate).as('cs'), (join) =>
        join.onRef('cs.interpretation_id', '=', 'o.interpretation_id'),
      )
      .innerJoin('scope as sc', 'sc.id', 'cs.scope_id')
      .innerJoin('market as m', 'm.id', 'sc.market_id')
      .innerJoin('source as src', 'src.id', 'sc.source_id')
      .select(['sc.source_id as sourceId', 'o.seller_id as sellerId'])
      .where('m.key', '=', marketKey)
      .where('src.enabled', '=', true)
      .where('o.condition', '=', 'new')
      .where('o.terms', '=', 'regular')
      .where('o.stock', '=', 'in_stock')
      .where('o.price_minor', 'is not', null)
      .where('o.verified_at', '<=', asOfDate)
      .where('o.verified_at', '>', freshWindowStart(asOfDate, freshnessHours))
      .execute();
    freshSources = new Set(freshRows.map((row) => row.sourceId)).size;
    eligibleSellers = new Set(freshRows.map((row) => row.sellerId)).size;
  }

  return {
    asOf: asOfDate.toISOString(),
    dataMode: readContext.dataMode,
    configuredSources: Number(configuredRow?.count ?? 0),
    publishedSources: Number(publishedRow?.count ?? 0),
    freshSources,
    eligibleSellers,
  };
}

export async function getOffers(
  db: Db,
  input: {
    marketKey: string;
    configSlug: string;
    boardSlug?: string;
    asOf?: string | Date;
    dataMode?: DataMode;
    readContext?: ReadContext;
    freshnessHours?: number;
  },
): Promise<OffersResponseDto> {
  const readContext = resolveOffersReadContext(input);
  const asOfDate = readContext.asOf;
  const freshnessHours = input.freshnessHours ?? DEFAULT_FRESHNESS_HOURS;

  const marketRow = await db
    .selectFrom('market')
    .select(['id', 'key', 'country', 'region', 'display_name', 'tz'])
    .where('key', '=', input.marketKey)
    .executeTakeFirst();
  if (!marketRow) throw new Error(`market not found: ${input.marketKey}`);
  const market: MarketDto = {
    key: marketRow.key,
    country: marketRow.country,
    region: marketRow.region,
    displayName: marketRow.display_name,
    tz: marketRow.tz,
  };

  const configRow = await db
    .selectFrom('gpu_config')
    .innerJoin('gpu_family', 'gpu_family.id', 'gpu_config.family_id')
    .select([
      'gpu_config.slug',
      'gpu_config.vram_mib',
      'gpu_config.memory_type',
      'gpu_config.form',
      'gpu_family.slug as familySlug',
      'gpu_family.vendor',
      'gpu_family.model',
    ])
    .where('gpu_config.slug', '=', input.configSlug)
    .executeTakeFirst();
  if (!configRow) throw new Error(`config not found: ${input.configSlug}`);
  const config = {
    slug: configRow.slug,
    title: configTitle({
      vendor: configRow.vendor,
      model: configRow.model,
      vramMib: Number(configRow.vram_mib),
      memoryType: configRow.memory_type,
      form: configRow.form,
    }),
  };

  let rowsQuery = db
    .selectFrom('observation as o')
    .innerJoin(currentSnapshotAt(db, asOfDate).as('cs'), (join) =>
      join.onRef('cs.interpretation_id', '=', 'o.interpretation_id'),
    )
    .innerJoin('scope as sc', 'sc.id', 'cs.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .innerJoin('seller as sel', 'sel.id', 'o.seller_id')
    .innerJoin('gpu_config as cfg', 'cfg.id', 'o.config_id')
    .innerJoin('gpu_family as fam', 'fam.id', 'cfg.family_id')
    .leftJoin('board as b', 'b.id', 'o.board_id')
    .select([
      'o.id',
      'o.url',
      'o.verified_at',
      'o.condition',
      'o.terms',
      'o.stock',
      'o.price_minor',
      'o.currency',
      'o.tax',
      'o.shipping_minor',
      'o.match_kind',
      'o.board_id',
      'b.slug as boardSlug',
      'b.brand as boardBrand',
      'b.variant as boardVariant',
      'm.key as marketKey',
      'm.country',
      'm.region',
      'm.display_name as marketDisplayName',
      'src.key as sourceKey',
      'src.store_name as storeName',
      'sel.key as sellerKey',
      'sel.display_name as sellerName',
      'cfg.slug as configSlug',
      'cfg.vram_mib',
      'cfg.memory_type',
      'cfg.form',
      'fam.vendor',
      'fam.model',
    ])
    .where('m.key', '=', input.marketKey)
    .where('cfg.slug', '=', input.configSlug)
    .where('src.enabled', '=', true)
    .where('o.condition', '=', 'new')
    .where('o.terms', '=', 'regular')
    .where('o.stock', '=', 'in_stock')
    .where('o.price_minor', 'is not', null);
  if (input.boardSlug) {
    rowsQuery = rowsQuery
      .where('o.match_kind', '=', 'board')
      .where('b.slug', '=', input.boardSlug);
  }
  const rows = await rowsQuery.orderBy('o.price_minor', 'asc').orderBy('sel.display_name', 'asc').execute();

  const offers: OfferDto[] = rows.map((row) => {
    const title = configTitle({
      vendor: row.vendor,
      model: row.model,
      vramMib: Number(row.vram_mib),
      memoryType: row.memory_type,
      form: row.form,
    });
    const priceMinor = String(row.price_minor);
    const currency = String(row.currency);
    const verifiedAt = toIso(row.verified_at);
    return {
      id: row.id,
      config: { slug: row.configSlug, title },
      board:
        row.boardSlug !== null && row.board_id !== null
          ? { slug: row.boardSlug, brand: row.boardBrand ?? '', variant: row.boardVariant ?? '' }
          : null,
      market: {
        key: row.marketKey,
        country: row.country,
        region: row.region,
        displayName: row.marketDisplayName,
      },
      store: { key: row.sourceKey, name: row.storeName },
      seller: { key: row.sellerKey, name: row.sellerName },
      url: row.url,
      price: { minor: priceMinor, currency, tax: row.tax },
      shipping:
        row.shipping_minor !== null ? { minor: String(row.shipping_minor), currency } : null,
      terms: row.terms,
      condition: row.condition,
      stock: row.stock,
      verifiedAt,
      freshUntil: new Date(Date.parse(verifiedAt) + freshnessHours * 3600_000).toISOString(),
      match: row.match_kind,
    };
  });

  const asOfMs = asOfDate.getTime();
  const freshOffers: OfferDto[] = [];
  const staleOffers: OfferDto[] = [];
  const futureOffers: OfferDto[] = [];
  for (const offer of offers) {
    const verifiedMs = Date.parse(offer.verifiedAt);
    if (verifiedMs > asOfMs) {
      futureOffers.push(offer);
    } else if (asOfMs < Date.parse(offer.freshUntil)) {
      freshOffers.push(offer);
    } else {
      staleOffers.push(offer);
    }
  }

  const groupsByKey = new Map<string, OfferGroupDto>();
  for (const offer of freshOffers) {
    const key = `${offer.price.currency}|${offer.price.tax}|${offer.condition}|${offer.terms}`;
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        currency: offer.price.currency,
        tax: offer.price.tax,
        condition: offer.condition,
        terms: offer.terms,
        offers: [],
      };
      groupsByKey.set(key, group);
    }
    group.offers.push(offer);
  }
  const groups = [...groupsByKey.values()];
  for (const group of groups) {
    group.offers.sort((a, b) => {
      const diff = BigInt(a.price.minor) - BigInt(b.price.minor);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      return a.seller.name.localeCompare(b.seller.name);
    });
  }

  const coverage = await computeCoverage(db, input.marketKey, readContext, freshnessHours, {
    freshSourceKeys: freshOffers.map((offer) => offer.store.key),
    eligibleSellerKeys: freshOffers.map((offer) => offer.seller.key),
  });
  const warnings: string[] = [];
  const modeNotice = dataModeNotice(readContext.dataMode);
  if (modeNotice) warnings.push(modeNotice);
  if (offers.some((offer) => offer.store.key.startsWith('demo-'))) {
    const syntheticNotice = dataModeNotice('synthetic-example');
    if (syntheticNotice && !warnings.includes(syntheticNotice)) warnings.push(syntheticNotice);
  }
  if (staleOffers.length > 0) {
    warnings.push(`Excluded ${staleOffers.length} stale offer(s) older than ${freshnessHours}h.`);
  }
  if (futureOffers.length > 0) {
    warnings.push(`Excluded ${futureOffers.length} offer(s) verified after the evaluation time.`);
  }
  if (freshOffers.length === 0) warnings.push('No eligible fresh offers for this market and configuration.');

  return {
    asOf: asOfDate.toISOString(),
    dataMode: readContext.dataMode,
    market,
    comparisonLevel: input.boardSlug ? 'board' : 'config',
    coverage,
    groups,
    warnings,
  };
}

export async function getCoverage(
  db: Db,
  marketKey: string,
  contextInput?: ReadContext | ReadContextLike | string | Date,
  options?: { freshnessHours?: number },
): Promise<CoverageDto> {
  const readContext = resolveReadContext(contextInput);
  return computeCoverage(
    db,
    marketKey,
    readContext,
    options?.freshnessHours ?? DEFAULT_FRESHNESS_HOURS,
  );
}

export interface ProvenanceOfferDto {
  observationId: string;
  publicationId: string;
  interpretationId: string;
  marketKey: string;
  sourceKey: string;
  storeName: string;
  configSlug: string;
  title: string;
  boardSlug: string | null;
  boardBrand: string | null;
  boardVariant: string | null;
  sellerKey: string;
  sellerName: string;
  url: string;
  priceMinor: string;
  currency: string;
  tax: string;
  condition: string;
  terms: string;
  stock: string;
  verifiedAt: string;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  captureRequestKey: string;
  captureUrl: string;
  captureVerifiedAt: string;
  bodyHash: string;
  locator: string;
}

export async function getOffersWithProvenance(
  db: Db,
  marketKey: string,
  contextInput?: ReadContext | ReadContextLike | string | Date,
): Promise<ProvenanceOfferDto[]> {
  const readContext = resolveReadContext(contextInput);
  const rows = await db
    .selectFrom('observation as o')
    .innerJoin(currentSnapshotAt(db, readContext.asOf).as('cs'), (join) =>
      join.onRef('cs.interpretation_id', '=', 'o.interpretation_id'),
    )
    .innerJoin('scope as sc', 'sc.id', 'cs.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .innerJoin('seller as sel', 'sel.id', 'o.seller_id')
    .innerJoin('gpu_config as cfg', 'cfg.id', 'o.config_id')
    .innerJoin('gpu_family as fam', 'fam.id', 'cfg.family_id')
    .leftJoin('board as b', 'b.id', 'o.board_id')
    .innerJoin('interpretation as i', 'i.id', 'o.interpretation_id')
    .innerJoin('stage_evidence as se', 'se.stage_id', 'o.stage_id')
    .innerJoin('capture as cap', 'cap.id', 'se.capture_id')
    .innerJoin('blob as bl', 'bl.sha256', 'cap.body_hash')
    .select([
      'o.id as observationId',
      'cs.publication_id as publicationId',
      'o.interpretation_id as interpretationId',
      'm.key as marketKey',
      'src.key as sourceKey',
      'src.store_name as storeName',
      'cfg.slug as configSlug',
      'cfg.vram_mib',
      'cfg.memory_type',
      'cfg.form',
      'fam.vendor',
      'fam.model',
      'b.slug as boardSlug',
      'b.brand as boardBrand',
      'b.variant as boardVariant',
      'sel.key as sellerKey',
      'sel.display_name as sellerName',
      'o.url',
      'o.price_minor',
      'o.currency',
      'o.tax',
      'o.condition',
      'o.terms',
      'o.stock',
      'o.verified_at',
      'i.adapter_build',
      'i.rules_version',
      'i.catalog_version',
      'cap.request_key as captureRequestKey',
      'cap.redacted_url as captureUrl',
      'cap.verified_at as captureVerifiedAt',
      'bl.sha256 as bodyHash',
      'se.locator',
    ])
    .where('m.key', '=', marketKey)
    .where('src.enabled', '=', true)
    .orderBy('cfg.slug', 'asc')
    .orderBy('o.price_minor', 'asc')
    .execute();
  return rows.map((row) => ({
    observationId: row.observationId,
    publicationId: row.publicationId,
    interpretationId: row.interpretationId,
    marketKey: row.marketKey,
    sourceKey: row.sourceKey,
    storeName: row.storeName,
    configSlug: row.configSlug,
    title: configTitle({
      vendor: row.vendor,
      model: row.model,
      vramMib: Number(row.vram_mib),
      memoryType: row.memory_type,
      form: row.form,
    }),
    boardSlug: row.boardSlug,
    boardBrand: row.boardBrand,
    boardVariant: row.boardVariant,
    sellerKey: row.sellerKey,
    sellerName: row.sellerName,
    url: row.url,
    priceMinor: String(row.price_minor),
    currency: row.currency ?? '',
    tax: row.tax,
    condition: row.condition,
    terms: row.terms,
    stock: row.stock,
    verifiedAt: toIso(row.verified_at),
    adapterBuild: row.adapter_build,
    rulesVersion: row.rules_version,
    catalogVersion: row.catalog_version,
    captureRequestKey: row.captureRequestKey,
    captureUrl: row.captureUrl,
    captureVerifiedAt: toIso(row.captureVerifiedAt),
    bodyHash: row.bodyHash,
    locator: row.locator,
  }));
}
