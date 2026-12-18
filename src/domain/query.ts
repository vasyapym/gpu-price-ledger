import { sql } from 'kysely';
import type { Db } from '../db.js';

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
  configuredSources: number;
  publishedSources: number;
  freshSources: number;
  eligibleSellers: number;
}

export interface OffersResponseDto {
  asOf: string;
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

export async function getOffers(
  db: Db,
  input: {
    marketKey: string;
    configSlug: string;
    boardSlug?: string;
    asOf?: string;
    freshnessHours?: number;
  },
): Promise<OffersResponseDto> {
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
    .selectFrom('current_observation as co')
    .innerJoin('scope as sc', 'sc.id', 'co.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .innerJoin('seller as sel', 'sel.id', 'co.seller_id')
    .innerJoin('gpu_config as cfg', 'cfg.id', 'co.config_id')
    .innerJoin('gpu_family as fam', 'fam.id', 'cfg.family_id')
    .leftJoin('board as b', 'b.id', 'co.board_id')
    .select([
      'co.id',
      'co.url',
      'co.verified_at',
      'co.condition',
      'co.terms',
      'co.stock',
      'co.price_minor',
      'co.currency',
      'co.tax',
      'co.shipping_minor',
      'co.match_kind',
      'co.board_id',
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
    .where('co.condition', '=', 'new')
    .where('co.terms', '=', 'regular')
    .where('co.stock', '=', 'in_stock')
    .where('co.price_minor', 'is not', null);
  if (input.boardSlug) {
    rowsQuery = rowsQuery
      .where('co.match_kind', '=', 'board')
      .where('b.slug', '=', input.boardSlug);
  }
  const rows = await rowsQuery.orderBy('co.price_minor', 'asc').orderBy('sel.display_name', 'asc').execute();
  const asOfDate = input.asOf ? new Date(input.asOf) : new Date();
  if (Number.isNaN(asOfDate.getTime())) throw new Error(`invalid asOf: ${input.asOf ?? ''}`);
  const freshnessHours = input.freshnessHours ?? DEFAULT_FRESHNESS_HOURS;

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
      verifiedAt: toIso(row.verified_at),
      freshUntil: new Date(new Date(row.verified_at).getTime() + freshnessHours * 3600_000).toISOString(),
      match: row.match_kind,
    };
  });
  const staleOffers = offers.filter((offer) => Date.parse(offer.freshUntil) < asOfDate.getTime());
  const freshOffers = offers.filter((offer) => Date.parse(offer.freshUntil) >= asOfDate.getTime());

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

  const configuredRow = await db
    .selectFrom('scope as sc')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', input.marketKey)
    .where('sc.active_from', '<=', sql<Date>`now()`)
    .where((eb) => eb.or([eb('sc.active_until', 'is', null), eb('sc.active_until', '>', sql<Date>`now()`)]))
    .executeTakeFirst();
  const publishedRow = await db
    .selectFrom('current_observation as co')
    .innerJoin('scope as sc', 'sc.id', 'co.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', input.marketKey)
    .executeTakeFirst();
  const publishedSources = Number(publishedRow?.count ?? 0);
  const freshSources = new Set(freshOffers.map((offer) => offer.store.key)).size;
  const eligibleSellers = new Set(freshOffers.map((offer) => offer.seller.key)).size;
  const warnings: string[] = [];
  if (offers.some((offer) => offer.store.key.startsWith('demo-'))) {
    warnings.push('Synthetic fixture data — not live market offers.');
  }
  if (staleOffers.length > 0) {
    warnings.push(`Excluded ${staleOffers.length} stale offer(s) older than ${freshnessHours}h.`);
  }
  if (freshOffers.length === 0) warnings.push('No eligible fresh offers for this market and configuration.');

  return {
    asOf: asOfDate.toISOString(),
    market,
    comparisonLevel: input.boardSlug ? 'board' : 'config',
    coverage: {
      configuredSources: Number(configuredRow?.count ?? 0),
      publishedSources,
      freshSources,
      eligibleSellers,
    },
    groups,
    warnings,
  };
}

export async function getCoverage(db: Db, marketKey: string): Promise<CoverageDto> {
  const configuredRow = await db
    .selectFrom('scope as sc')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', marketKey)
    .where('sc.active_from', '<=', sql<Date>`now()`)
    .where((eb) => eb.or([eb('sc.active_until', 'is', null), eb('sc.active_until', '>', sql<Date>`now()`)]))
    .executeTakeFirst();
  const publishedRow = await db
    .selectFrom('current_observation as co')
    .innerJoin('scope as sc', 'sc.id', 'co.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .select(sql<number>`count(distinct sc.source_id)::int`.as('count'))
    .where('m.key', '=', marketKey)
    .executeTakeFirst();
  const publishedSources = Number(publishedRow?.count ?? 0);
  const sellersRow = await db
    .selectFrom('current_observation as co')
    .innerJoin('scope as sc', 'sc.id', 'co.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .select(sql<number>`count(distinct co.seller_id)::int`.as('count'))
    .where('m.key', '=', marketKey)
    .where('src.enabled', '=', true)
    .where('co.condition', '=', 'new')
    .where('co.terms', '=', 'regular')
    .where('co.stock', '=', 'in_stock')
    .where('co.price_minor', 'is not', null)
    .executeTakeFirst();
  return {
    configuredSources: Number(configuredRow?.count ?? 0),
    publishedSources,
    freshSources: publishedSources,
    eligibleSellers: Number(sellersRow?.count ?? 0),
  };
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

export async function getOffersWithProvenance(db: Db, marketKey: string): Promise<ProvenanceOfferDto[]> {
  const rows = await db
    .selectFrom('current_observation as co')
    .innerJoin('scope as sc', 'sc.id', 'co.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .innerJoin('seller as sel', 'sel.id', 'co.seller_id')
    .innerJoin('gpu_config as cfg', 'cfg.id', 'co.config_id')
    .innerJoin('gpu_family as fam', 'fam.id', 'cfg.family_id')
    .leftJoin('board as b', 'b.id', 'co.board_id')
    .innerJoin('interpretation as i', 'i.id', 'co.interpretation_id')
    .innerJoin('publication as p', (join) =>
      join
        .onRef('p.interpretation_id', '=', 'co.interpretation_id')
        .onRef('p.scope_id', '=', 'co.scope_id')
        .onRef('p.scheduled_for', '=', 'co.scheduled_for')
        .on('p.superseded_at', 'is', null),
    )
    .innerJoin('stage_evidence as se', 'se.stage_id', 'co.stage_id')
    .innerJoin('capture as cap', 'cap.id', 'se.capture_id')
    .innerJoin('blob as bl', 'bl.sha256', 'cap.body_hash')
    .select([
      'co.id as observationId',
      'p.id as publicationId',
      'co.interpretation_id as interpretationId',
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
      'co.url',
      'co.price_minor',
      'co.currency',
      'co.tax',
      'co.condition',
      'co.terms',
      'co.stock',
      'co.verified_at',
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
    .orderBy('co.price_minor', 'asc')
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
