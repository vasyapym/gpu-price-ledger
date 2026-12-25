import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';
import { validatePublicProductUrl } from './public-link.js';
import { ReadError } from './read-errors.js';
import { marketCurrency } from '../markets.js';
import { findSource } from '../sources/registry.js';
import { verifyMarketRegion } from '../sources/region.js';
import { withReadSnapshot } from './read-snapshot.js';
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

export interface CurrentScopeSnapshot {
  sourceId: string;
  sourceKey: string;
  storeName: string;
  sourceEnabled: boolean;
  scopeId: string;
  boundaryVersion: number;
  publicationId: string | null;
  scheduledFor: string | null;
  interpretationId: string | null;
  publishedAt: string | null;
}

export interface CurrentObservationRow {
  observationId: string;
  interpretationId: string;
  scopeId: string;
  sourceId: string;
  sourceKey: string;
  storeName: string;
  sellerId: string;
  sellerKey: string;
  sellerName: string;
  url: string;
  verifiedAt: string;
  condition: string;
  terms: string;
  stock: string;
  priceMinor: string | null;
  currency: string | null;
  tax: string;
  shippingMinor: string | null;
  matchKind: 'config' | 'board';
  boardId: string | null;
  boardSlug: string | null;
  boardBrand: string | null;
  boardVariant: string | null;
  marketKey: string;
  country: string;
  region: string | null;
  marketDisplayName: string;
  configSlug: string;
  vramMib: number;
  memoryType: string;
  form: 'desktop' | 'mobile';
  vendor: string;
  model: string;
  stagePayload: unknown;
}

export interface ClassifiedObservation {
  observationId: string;
  interpretationId: string;
  scopeId: string;
  sourceId: string;
  sellerId: string;
  sourceKey: string;
  sellerName: string;
  age: 'future' | 'fresh' | 'expired';
  lane: boolean;
  priced: boolean;
  candidate: boolean;
  linkValid: boolean;
  eligible: boolean;
  verifiedAt: string;
  freshUntil: string;
  expiryMs: number;
  stock: 'in_stock' | 'out' | 'preorder' | 'unknown';
  row: CurrentObservationRow;
}

export interface ShoppingDiagnostics {
  selectedObservations: number;
  qualifyingCandidates: number;
  eligibleOffers: number;
  freshObservations: number;
  expiredObservations: number;
  futureObservations: number;
  freshLaneObservations: number;
  freshLaneOutOfStock: number;
  freshLanePreorder: number;
  freshLaneUnknownStock: number;
  expiredCandidates: number;
  futureCandidates: number;
  missingPriceInStock: number;
  nonqualifyingLane: number;
  invalidLinks: number;
}

export interface ShoppingProjection {
  asOf: Date;
  context: ReadContext;
  market: MarketDto;
  inventory: CurrentScopeSnapshot[];
  selectedConfig: { slug: string; title: string } | null;
  observations: ClassifiedObservation[];
  eligible: ClassifiedObservation[];
  coverage: CoverageDto;
  diagnostics: ShoppingDiagnostics;
}

export interface ShoppingSelection {
  configSlug?: string | undefined;
  boardSlug?: string | undefined;
}

export interface ShoppingProjectionInput {
  context: ReadContext;
  marketKey: string;
  freshnessHours?: number;
  filter?: ShoppingSelection;
}

function configuredFreshnessBudget(freshnessHours: number): number {
  if (typeof freshnessHours !== 'number' || !Number.isFinite(freshnessHours) || freshnessHours <= 0) {
    throw new ReadError('INVALID_QUERY', 'freshnessHours must be a positive finite number');
  }
  const budgetMs = freshnessHours * 3600_000;
  if (!Number.isFinite(budgetMs) || !Number.isSafeInteger(budgetMs) || budgetMs <= 0) {
    throw new ReadError('INVALID_QUERY', 'freshnessHours must produce an exact safe millisecond budget');
  }
  return budgetMs;
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ReadError('READ_INCONSISTENT', 'stored instant is invalid');
  }
  return date.toISOString();
}

function configTitle(row: {
  vendor: string;
  model: string;
  vramMib: number;
  memoryType: string;
  form: string;
}): string {
  const gb = row.vramMib % 1024 === 0 ? `${row.vramMib / 1024}GB` : `${row.vramMib}MiB`;
  return `${row.vendor} ${row.model} ${gb} ${row.memoryType} ${row.form === 'desktop' ? 'desktop' : 'mobile'}`;
}

function idCompare(left: string, right: string): number {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  } catch {
    return left.localeCompare(right);
  }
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
 * Parameterized current-snapshot relation: one row per active scope, pointing at the latest
 * nonsuperseded accepted publication scheduled at or before `asOf`. Audit times are not
 * compared to `asOf`; current committed publication/rejection/disable facts belong to the
 * surrounding coherent read snapshot.
 */
export function currentSnapshotAt(db: Executor, asOf: Date) {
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

export function resolveOffersReadContext(input: {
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

function stageCandidateRegion(row: CurrentObservationRow): {
  present: boolean;
  evidence: string;
  attrs: Record<string, string>;
} {
  const payload =
    row.stagePayload && typeof row.stagePayload === 'object' && !Array.isArray(row.stagePayload)
      ? (row.stagePayload as Record<string, unknown>)
      : null;
  const candidate =
    payload?.candidate && typeof payload.candidate === 'object' && !Array.isArray(payload.candidate)
      ? (payload.candidate as Record<string, unknown>)
      : null;
  const evidence = typeof candidate?.regionEvidence === 'string' ? candidate.regionEvidence : '';
  const rawAttrs =
    candidate?.attrs && typeof candidate.attrs === 'object' && !Array.isArray(candidate.attrs)
      ? (candidate.attrs as Record<string, unknown>)
      : {};
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawAttrs)) {
    if (typeof value === 'string') attrs[key] = value;
  }
  return { present: candidate !== null, evidence, attrs };
}

function classifyObservation(
  row: CurrentObservationRow,
  asOfMs: number,
  budgetMs: number,
  marketKey: string,
  expectedCurrency: string | null,
  sqlAge?: 'future' | 'fresh' | 'expired',
): ClassifiedObservation {
  const verifiedAt = toIso(row.verifiedAt);
  const verifiedMs = Date.parse(verifiedAt);
  if (!Number.isFinite(verifiedMs)) {
    throw new ReadError('READ_INCONSISTENT', 'observation verification instant is not finite');
  }
  const expiryMs = verifiedMs + budgetMs;
  if (!Number.isFinite(expiryMs) || Number.isNaN(new Date(expiryMs).getTime())) {
    throw new ReadError('READ_INCONSISTENT', 'observation expiry instant is outside supported range');
  }
  const freshUntil = new Date(expiryMs).toISOString();
  const age: ClassifiedObservation['age'] =
    sqlAge === 'future' || sqlAge === 'fresh' || sqlAge === 'expired'
      ? sqlAge
      : verifiedMs > asOfMs
        ? 'future'
        : asOfMs < expiryMs
          ? 'fresh'
          : 'expired';
  const lane = row.condition === 'new' && row.terms === 'regular';
  const currencyValid = expectedCurrency === null || row.currency === expectedCurrency;
  const priced = row.priceMinor !== null && row.currency !== null && currencyValid;
  let regionValid = true;
  if (marketKey === 'us-online') {
    const region = stageCandidateRegion(row);
    if (region.present) {
      regionValid = (findSource(row.sourceKey)?.verifyRegion ?? ((e, a, r) => verifyMarketRegion(marketKey, e, a, r)))(region.evidence, region.attrs, row.region).ok;
    }
  }
  const candidate = lane && row.stock === 'in_stock' && priced && regionValid;
  const linkValid = validatePublicProductUrl(row.url, row.sourceKey) !== null;
  return {
    observationId: row.observationId,
    interpretationId: row.interpretationId,
    scopeId: row.scopeId,
    sourceId: row.sourceId,
    sellerId: row.sellerId,
    sourceKey: row.sourceKey,
    sellerName: row.sellerName,
    age,
    lane,
    priced,
    candidate,
    linkValid,
    eligible: candidate && age === 'fresh' && linkValid,
    verifiedAt,
    freshUntil,
    expiryMs,
    stock:
      row.stock === 'in_stock' || row.stock === 'out' || row.stock === 'preorder'
        ? row.stock
        : 'unknown',
    row,
  };
}

function summarizeShopping(
  inventory: CurrentScopeSnapshot[],
  eligible: ClassifiedObservation[],
  context: ReadContext,
): CoverageDto {
  const enabledInventory = inventory.filter((scope) => scope.sourceEnabled);
  const configuredSources = new Set(enabledInventory.map((scope) => scope.sourceId)).size;
  const publishedSources = new Set(
    enabledInventory
      .filter((scope) => scope.publicationId !== null)
      .map((scope) => scope.sourceId),
  ).size;
  const freshSources = new Set(eligible.map((row) => row.sourceId)).size;
  const eligibleSellers = new Set(eligible.map((row) => row.sellerId)).size;
  return {
    asOf: context.asOf.toISOString(),
    dataMode: context.dataMode,
    configuredSources,
    publishedSources,
    freshSources,
    eligibleSellers,
  };
}

function summarizeDiagnostics(observations: ClassifiedObservation[]): ShoppingDiagnostics {
  let freshObservations = 0;
  let expiredObservations = 0;
  let futureObservations = 0;
  let freshLaneObservations = 0;
  let freshLaneOutOfStock = 0;
  let freshLanePreorder = 0;
  let freshLaneUnknownStock = 0;
  let expiredCandidates = 0;
  let futureCandidates = 0;
  let missingPriceInStock = 0;
  let nonqualifyingLane = 0;
  let invalidLinks = 0;
  let qualifyingCandidates = 0;
  let eligibleOffers = 0;
  for (const row of observations) {
    if (row.age === 'fresh') freshObservations += 1;
    else if (row.age === 'expired') expiredObservations += 1;
    else futureObservations += 1;
    if (row.age === 'fresh' && row.lane) {
      freshLaneObservations += 1;
      if (row.stock === 'out') freshLaneOutOfStock += 1;
      else if (row.stock === 'preorder') freshLanePreorder += 1;
      else if (row.stock === 'unknown') freshLaneUnknownStock += 1;
    }
    if (row.candidate) qualifyingCandidates += 1;
    if (row.candidate && row.age === 'expired') expiredCandidates += 1;
    if (row.candidate && row.age === 'future') futureCandidates += 1;
    if (row.lane && row.stock === 'in_stock' && row.row.priceMinor === null) missingPriceInStock += 1;
    if (!row.lane) nonqualifyingLane += 1;
    if (!row.linkValid) invalidLinks += 1;
    if (row.eligible) eligibleOffers += 1;
  }
  return {
    selectedObservations: observations.length,
    qualifyingCandidates,
    eligibleOffers,
    freshObservations,
    expiredObservations,
    futureObservations,
    freshLaneObservations,
    freshLaneOutOfStock,
    freshLanePreorder,
    freshLaneUnknownStock,
    expiredCandidates,
    futureCandidates,
    missingPriceInStock,
    nonqualifyingLane,
    invalidLinks,
  };
}

export async function loadShoppingProjection(
  tx: Executor,
  input: ShoppingProjectionInput,
): Promise<ShoppingProjection> {
  const context = createReadContext(input.context.asOf, input.context.dataMode);
  const asOfDate = context.asOf;
  const asOfMs = asOfDate.getTime();
  if (!Number.isFinite(asOfMs)) throw new ReadError('INVALID_QUERY', 'invalid evaluation instant');
  const budgetMs = configuredFreshnessBudget(input.freshnessHours ?? DEFAULT_FRESHNESS_HOURS);

  const marketRow = await tx
    .selectFrom('market')
    .select(['id', 'key', 'country', 'region', 'display_name', 'tz'])
    .where('key', '=', input.marketKey)
    .executeTakeFirst();
  if (!marketRow) {
    throw new ReadError('MARKET_NOT_FOUND', `market not found: ${input.marketKey}`);
  }
  const market: MarketDto = {
    key: marketRow.key,
    country: marketRow.country,
    region: marketRow.region,
    displayName: marketRow.display_name,
    tz: marketRow.tz,
  };

  let selectedConfig: { slug: string; title: string } | null = null;
  if (input.filter?.configSlug !== undefined) {
    const configRow = await tx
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
      .where('gpu_config.slug', '=', input.filter.configSlug)
      .executeTakeFirst();
    if (!configRow) {
      throw new ReadError('CONFIG_NOT_FOUND', `config not found: ${input.filter.configSlug}`);
    }
    selectedConfig = {
      slug: configRow.slug,
      title: configTitle({
        vendor: configRow.vendor,
        model: configRow.model,
        vramMib: Number(configRow.vram_mib),
        memoryType: configRow.memory_type,
        form: configRow.form,
      }),
    };
  }

  const inventoryRows = await tx
    .selectFrom('scope as sc')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .leftJoin(currentSnapshotAt(tx, asOfDate).as('cs'), 'cs.scope_id', 'sc.id')
    .select([
      'src.id as sourceId',
      'src.key as sourceKey',
      'src.store_name as storeName',
      'src.enabled as sourceEnabled',
      'sc.id as scopeId',
      'sc.boundary_version as boundaryVersion',
      'cs.publication_id',
      'cs.scheduled_for',
      'cs.interpretation_id',
      'cs.published_at',
    ])
    .where('m.key', '=', input.marketKey)
    .where('sc.active_from', '<=', asOfDate)
    .where((eb) => eb.or([eb('sc.active_until', 'is', null), eb('sc.active_until', '>', asOfDate)]))
    .orderBy('src.key', 'asc')
    .orderBy('sc.id', 'asc')
    .execute();
  const inventory: CurrentScopeSnapshot[] = inventoryRows.map((row) => ({
    sourceId: String(row.sourceId),
    sourceKey: row.sourceKey,
    storeName: row.storeName,
    sourceEnabled: row.sourceEnabled,
    scopeId: String(row.scopeId),
    boundaryVersion: Number(row.boundaryVersion),
    publicationId: row.publication_id === null ? null : String(row.publication_id),
    scheduledFor: row.scheduled_for === null ? null : toIso(row.scheduled_for),
    interpretationId:
      row.interpretation_id === null ? null : String(row.interpretation_id),
    publishedAt: row.published_at === null ? null : toIso(row.published_at),
  }));

  let observationQuery = tx
    .selectFrom('observation as o')
    .innerJoin(currentSnapshotAt(tx, asOfDate).as('cs'), (join) =>
      join.onRef('cs.interpretation_id', '=', 'o.interpretation_id'),
    )
    .innerJoin('scope as sc', 'sc.id', 'cs.scope_id')
    .innerJoin('market as m', 'm.id', 'sc.market_id')
    .innerJoin('source as src', 'src.id', 'sc.source_id')
    .innerJoin('seller as sel', 'sel.id', 'o.seller_id')
    .innerJoin('gpu_config as cfg', 'cfg.id', 'o.config_id')
    .innerJoin('gpu_family as fam', 'fam.id', 'cfg.family_id')
    .leftJoin('board as b', 'b.id', 'o.board_id')
    .leftJoin('stage as st', 'st.id', 'o.stage_id')
    .select([
      'o.id as observationId',
      'o.interpretation_id as interpretationId',
      'sc.id as scopeId',
      'src.id as sourceId',
      'src.key as sourceKey',
      'src.store_name as storeName',
      'sel.id as sellerId',
      'sel.key as sellerKey',
      'sel.display_name as sellerName',
      'o.url as url',
      'o.verified_at as verifiedAt',
      'o.condition as condition',
      'o.terms as terms',
      'o.stock as stock',
      'o.price_minor as priceMinor',
      'o.currency as currency',
      'o.tax as tax',
      'o.shipping_minor as shippingMinor',
      'o.match_kind as matchKind',
      'o.board_id as boardId',
      'b.slug as boardSlug',
      'b.brand as boardBrand',
      'b.variant as boardVariant',
      'm.key as marketKey',
      'm.country as country',
      'm.region as region',
      'm.display_name as marketDisplayName',
      'cfg.slug as configSlug',
      'cfg.vram_mib as vramMib',
      'cfg.memory_type as memoryType',
      'cfg.form as form',
      'fam.vendor as vendor',
      'fam.model as model',
      'st.payload as stagePayload',
      sql<'future' | 'fresh' | 'expired'>`case
        when o.verified_at > ${asOfDate.toISOString()}::timestamptz then 'future'
        when o.verified_at + (${String(budgetMs)}::bigint * interval '1 millisecond') > ${asOfDate.toISOString()}::timestamptz then 'fresh'
        else 'expired' end`.as('sqlAge'),
    ])
    .where('m.key', '=', input.marketKey)
    .where('src.enabled', '=', true);
  if (input.filter?.configSlug !== undefined) {
    observationQuery = observationQuery.where('cfg.slug', '=', input.filter.configSlug);
  }
  if (input.filter?.boardSlug !== undefined) {
    observationQuery = observationQuery
      .where('o.match_kind', '=', 'board')
      .where('b.slug', '=', input.filter.boardSlug);
  }
  const observationRows = await observationQuery
    .orderBy('o.id', 'asc')
    .execute();
  const sqlAges = new Map<string, 'future' | 'fresh' | 'expired'>();
  const rows: CurrentObservationRow[] = observationRows.map((row) => {
    const observationId = String(row.observationId);
    sqlAges.set(observationId, row.sqlAge);
    return ({
    observationId: String(row.observationId),
    interpretationId: String(row.interpretationId),
    scopeId: String(row.scopeId),
    sourceId: String(row.sourceId),
    sourceKey: row.sourceKey,
    storeName: row.storeName,
    sellerId: String(row.sellerId),
    sellerKey: row.sellerKey,
    sellerName: row.sellerName,
    url: row.url,
    verifiedAt: toIso(row.verifiedAt),
    condition: row.condition,
    terms: row.terms,
    stock: row.stock,
    priceMinor: row.priceMinor === null ? null : String(row.priceMinor),
    currency: row.currency === null ? null : String(row.currency),
    tax: row.tax,
    shippingMinor: row.shippingMinor === null ? null : String(row.shippingMinor),
    matchKind: row.matchKind === 'board' ? 'board' : 'config',
    boardId: row.boardId === null ? null : String(row.boardId),
    boardSlug: row.boardSlug,
    boardBrand: row.boardBrand,
    boardVariant: row.boardVariant,
    marketKey: row.marketKey,
    country: row.country,
    region: row.region,
    marketDisplayName: row.marketDisplayName,
    configSlug: row.configSlug,
    vramMib: Number(row.vramMib),
    memoryType: row.memoryType,
    form: row.form === 'mobile' ? 'mobile' : 'desktop',
    vendor: row.vendor,
    model: row.model,
    stagePayload: row.stagePayload,
  }); });

  // Assert the selected observations belong to one selected scope snapshot each.
  const selectedScopeIds = new Set(inventory.map((scope) => scope.scopeId));
  const inventoryByScopeId = new Map(inventory.map((scope) => [scope.scopeId, scope]));
  const seenObservationIds = new Set<string>();
  for (const row of rows) {
    if (!selectedScopeIds.has(row.scopeId)) {
      throw new ReadError('READ_INCONSISTENT', 'current observation is outside selected scope inventory');
    }
    if (seenObservationIds.has(row.observationId)) {
      throw new ReadError('READ_INCONSISTENT', 'current observation identity is duplicated');
    }
    seenObservationIds.add(row.observationId);
    const scope = inventoryByScopeId.get(row.scopeId);
    if (!scope || scope.sourceId !== row.sourceId || scope.interpretationId !== row.interpretationId) {
      throw new ReadError('READ_INCONSISTENT', 'current observation does not match selected scope snapshot');
    }
  }

  const expectedCurrency = marketCurrency(market.key);
  const observations = rows.map((row) =>
    classifyObservation(row, asOfMs, budgetMs, market.key, expectedCurrency, sqlAges.get(row.observationId)),
  );
  const eligible = observations.filter((row) => row.eligible);
  const coverage = summarizeShopping(inventory, eligible, context);
  const diagnostics = summarizeDiagnostics(observations);
  return {
    asOf: asOfDate,
    context,
    market,
    inventory,
    selectedConfig,
    observations,
    eligible,
    coverage,
    diagnostics,
  };
}

function buildOffer(row: ClassifiedObservation): OfferDto {
  const r = row.row;
  const title = configTitle({
    vendor: r.vendor,
    model: r.model,
    vramMib: r.vramMib,
    memoryType: r.memoryType,
    form: r.form,
  });
  return {
    id: r.observationId,
    config: { slug: r.configSlug, title },
    board:
      r.boardId !== null && r.boardSlug !== null
        ? { slug: r.boardSlug, brand: r.boardBrand ?? '', variant: r.boardVariant ?? '' }
        : null,
    market: {
      key: r.marketKey,
      country: r.country,
      region: r.region,
      displayName: r.marketDisplayName,
    },
    store: { key: r.sourceKey, name: r.storeName },
    seller: { key: r.sellerKey, name: r.sellerName },
    url: r.url,
    price: {
      minor: r.priceMinor!,
      currency: r.currency!,
      tax: r.tax,
    },
    shipping:
      r.shippingMinor !== null
        ? { minor: r.shippingMinor, currency: r.currency! }
        : null,
    terms: r.terms,
    condition: r.condition,
    stock: r.stock,
    verifiedAt: row.verifiedAt,
    freshUntil: row.freshUntil,
    match: r.matchKind,
  };
}

export function buildShoppingOffers(projection: ShoppingProjection): OfferDto[] {
  return projection.eligible.map(buildOffer);
}

export function groupShoppingOffers(offers: OfferDto[]): OfferGroupDto[] {
  const groupsByKey = new Map<string, OfferGroupDto>();
  for (const offer of offers) {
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
  const keys = [...groupsByKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const groups: OfferGroupDto[] = [];
  for (const key of keys) {
    const group = groupsByKey.get(key)!;
    group.offers.sort((a, b) => {
      const diff = BigInt(a.price.minor) - BigInt(b.price.minor);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      const sellerComp = a.seller.name.localeCompare(b.seller.name);
      if (sellerComp !== 0) return sellerComp;
      return idCompare(a.id, b.id);
    });
    groups.push(group);
  }
  return groups;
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
  return withReadSnapshot(db, (tx) => getOffersInSnapshot(tx, input, readContext));
}

export type HomeOffersResult =
  | { kind: 'empty-catalog' }
  | { kind: 'offers'; dto: OffersResponseDto };

/** Home page: resolve the default config and compare inside one coherent read snapshot. */
export async function getHomeOffers(
  db: Db,
  input: {
    marketKey: string;
    readContext: ReadContext;
    configSlug?: string;
    boardSlug?: string;
  },
): Promise<HomeOffersResult> {
  const readContext = createReadContext(input.readContext.asOf, input.readContext.dataMode);
  return withReadSnapshot(db, async (tx) => {
    let configSlug = input.configSlug;
    if (configSlug === undefined) {
      const first = await tx
        .selectFrom('gpu_config')
        .select('slug')
        .orderBy('slug', 'asc')
        .executeTakeFirst();
      if (!first) return { kind: 'empty-catalog' as const };
      configSlug = first.slug;
    }
    const dto = await getOffersInSnapshot(
      tx,
      {
        marketKey: input.marketKey,
        configSlug,
        ...(input.boardSlug !== undefined ? { boardSlug: input.boardSlug } : {}),
      },
      readContext,
    );
    return { kind: 'offers' as const, dto };
  });
}

export async function getOffersInSnapshot(
  tx: Executor,
  input: {
    marketKey: string;
    configSlug: string;
    boardSlug?: string;
    freshnessHours?: number;
  },
  readContext: ReadContext,
): Promise<OffersResponseDto> {
  const projection = await loadShoppingProjection(tx, {
    context: readContext,
    marketKey: input.marketKey,
    ...(input.freshnessHours !== undefined ? { freshnessHours: input.freshnessHours } : {}),
    filter: {
      configSlug: input.configSlug,
      ...(input.boardSlug !== undefined ? { boardSlug: input.boardSlug } : {}),
    },
  });
  const freshnessHours = input.freshnessHours ?? DEFAULT_FRESHNESS_HOURS;
  const offers = buildShoppingOffers(projection);
  const groups = groupShoppingOffers(offers);
  const warnings: string[] = [];
  const modeNotice = dataModeNotice(projection.context.dataMode);
  if (modeNotice) warnings.push(modeNotice);
  if (projection.observations.some((row) => row.row.sourceKey.startsWith('demo-'))) {
    const syntheticNotice = dataModeNotice('synthetic-example');
    if (syntheticNotice && !warnings.includes(syntheticNotice)) warnings.push(syntheticNotice);
  }
  if (projection.diagnostics.expiredCandidates > 0) {
    warnings.push(
      `Excluded ${projection.diagnostics.expiredCandidates} stale offer(s) older than ${freshnessHours}h.`,
    );
  }
  if (projection.diagnostics.futureCandidates > 0) {
    warnings.push(
      `Excluded ${projection.diagnostics.futureCandidates} offer(s) verified after the evaluation time.`,
    );
  }
  if (projection.diagnostics.invalidLinks > 0) {
    warnings.push(`Excluded ${projection.diagnostics.invalidLinks} observation(s) with an unsafe product link.`);
  }
  if (offers.length === 0) warnings.push('No eligible fresh offers for this market and configuration.');
  return {
    asOf: projection.asOf.toISOString(),
    dataMode: projection.context.dataMode,
    market: projection.market,
    comparisonLevel: input.boardSlug ? 'board' : 'config',
    coverage: projection.coverage,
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
  return withReadSnapshot(db, (tx) =>
    getCoverageInSnapshot(tx, marketKey, readContext, options),
  );
}

export async function getCoverageInSnapshot(
  tx: Executor,
  marketKey: string,
  readContext: ReadContext,
  options?: { freshnessHours?: number },
): Promise<CoverageDto> {
  const projection = await loadShoppingProjection(tx, {
    context: readContext,
    marketKey,
    ...(options?.freshnessHours !== undefined ? { freshnessHours: options.freshnessHours } : {}),
  });
  return projection.coverage;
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
  return withReadSnapshot(db, async (tx) => {
    const rows = await tx
      .selectFrom('observation as o')
      .innerJoin(currentSnapshotAt(tx, readContext.asOf).as('cs'), (join) =>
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
      .leftJoin('stage as st', 'st.id', 'o.stage_id')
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
        'm.region as marketRegion',
        'st.payload as stagePayload',
      ])
      .where('m.key', '=', marketKey)
      .where('src.enabled', '=', true)
      .orderBy('cfg.slug', 'asc')
      .orderBy('o.price_minor', 'asc')
      .execute();
    const expectedCurrency = marketCurrency(marketKey);
    return rows.filter((row) => {
      if (expectedCurrency !== null && row.currency !== expectedCurrency) return false;
      if (marketKey === 'us-online') {
        const payload = row.stagePayload && typeof row.stagePayload === 'object' && !Array.isArray(row.stagePayload)
          ? (row.stagePayload as Record<string, unknown>)
          : null;
        const candidate = payload?.candidate && typeof payload.candidate === 'object' && !Array.isArray(payload.candidate)
          ? (payload.candidate as Record<string, unknown>)
          : null;
        if (candidate !== null) {
          const evidence = typeof candidate['regionEvidence'] === 'string' ? candidate['regionEvidence'] : '';
          const rawAttrs = candidate['attrs'] && typeof candidate['attrs'] === 'object' && !Array.isArray(candidate['attrs'])
            ? (candidate['attrs'] as Record<string, unknown>)
            : {};
          const attrs: Record<string, string> = {};
          for (const [key, value] of Object.entries(rawAttrs)) {
            if (typeof value === 'string') attrs[key] = value;
          }
          const verifyRegion =
            findSource(row.sourceKey)?.verifyRegion ??
            ((e: string, a: Record<string, string>, r: string | null) =>
              verifyMarketRegion(marketKey, e, a, r));
          if (!verifyRegion(evidence, attrs, row.marketRegion).ok) return false;
        }
      }
      return true;
    }).map((row) => ({
      observationId: String(row.observationId),
      publicationId: String(row.publicationId),
      interpretationId: String(row.interpretationId),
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
  });
}
