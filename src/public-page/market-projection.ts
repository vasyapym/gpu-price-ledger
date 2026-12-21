import { sql } from 'kysely';
import { closeDb, createDb, type Db } from '../db.js';
import type { Executor } from '../domain/executor.js';
import { normalizeMpn } from '../domain/identity.js';
import { getLedgerIdentity } from '../domain/profile-guard.js';
import { validatePublicProductUrl } from '../domain/public-link.js';
import { DEFAULT_FRESHNESS_HOURS } from '../domain/query.js';
import { withReadSnapshot } from '../domain/read-snapshot.js';
import {
  loadReviewedConfig,
  resolveReviewedMarketKey,
  reviewedRegionForEvidence,
  type ReviewedConfig,
  type ReviewedMarketKey,
} from '../domain/reviewed-config.js';

const TAXES = new Set(['included', 'excluded', 'unknown']);
const FRESHNESS_MS = DEFAULT_FRESHNESS_HOURS * 60 * 60 * 1000;

export type PublicTaxLane = 'included' | 'excluded' | 'unknown';
export type BoardClassification = 'comparison' | 'priced' | 'empty';
export type TrackedSourceState = 'eligible' | 'tracked-without-eligible-offer';

export interface ConfigurationIdentity {
  readonly slug: string;
  readonly familySlug: string;
  readonly vendor: string;
  readonly model: string;
  readonly vramMiB: number;
  readonly memoryType: string;
  readonly form: 'desktop' | 'mobile';
}

export interface BoardIdentity {
  readonly slug: string;
  readonly configSlug: string;
  readonly brand: string;
  readonly variant: string;
  readonly revision: string;
  /** Exact reviewed display MPN, never scraped title prose. */
  readonly displayMpn: string;
  readonly config: ConfigurationIdentity;
}

export interface MarketIdentityFacts {
  readonly key: ReviewedMarketKey;
  readonly country: string;
  readonly region: string | null;
  readonly displayName: string;
  readonly timezone: string;
  /** Alias matching the reviewed catalog's `tz` field. */
  readonly tz: string;
  readonly currency: string;
}

export interface OfferMoneyFact {
  readonly minor: string;
  readonly currency: string;
}

export interface OfferFact {
  readonly store: { readonly key: string; readonly name: string };
  readonly seller: { readonly key: string; readonly name: string };
  readonly board: { readonly slug: string; readonly configSlug: string; readonly displayMpn: string };
  readonly url: string;
  readonly price: OfferMoneyFact & { readonly tax: PublicTaxLane };
  readonly shipping: OfferMoneyFact | null;
  readonly condition: 'new';
  readonly terms: 'regular';
  readonly verifiedAt: string;
  readonly freshUntil: string;
}

export interface OfferLane {
  readonly currency: string;
  readonly tax: PublicTaxLane;
  readonly condition: 'new';
  readonly terms: 'regular';
  readonly offers: readonly OfferFact[];
  /** Distinct independent sellers present in this lane. */
  readonly sellers: readonly { readonly key: string; readonly name: string }[];
  /** True only when at least two independent sellers have eligible offers in this lane. */
  readonly comparable: boolean;
}

export interface BoardSourceCoverage {
  readonly sourceKey: string;
  readonly storeName: string;
  readonly sellerKey: string;
  readonly state: TrackedSourceState;
}

export interface BoardProjection {
  readonly board: BoardIdentity;
  /** Exact reviewed tracked source subset for this board; untracked pairs are absent. */
  readonly sources: readonly BoardSourceCoverage[];
  readonly lanes: readonly OfferLane[];
  readonly classification: BoardClassification;
}

export interface MarketProjection {
  readonly kind: 'historical';
  readonly market: MarketIdentityFacts;
  readonly asOf: string;
  readonly boards: readonly BoardProjection[];
  readonly offerCount: number;
}

export type PublicProjectionFailureCode =
  | 'LEDGER_PROFILE_MISMATCH'
  | 'MARKET_MISMATCH'
  | 'READ_FAILED';

export type MarketProjectionOutcome =
  | {
      readonly status: 'edition';
      readonly marketKey: ReviewedMarketKey;
      readonly projection: MarketProjection;
    }
  | { readonly status: 'no-publication'; readonly marketKey: ReviewedMarketKey }
  | {
      readonly status: 'failed';
      readonly marketKey: ReviewedMarketKey;
      readonly code: PublicProjectionFailureCode;
    };

export class PublicProjectionError extends Error {
  constructor(
    readonly code: Exclude<PublicProjectionFailureCode, 'READ_FAILED'> | 'INVALID_TIMESTAMP',
    message: string,
  ) {
    super(message);
    this.name = 'PublicProjectionError';
  }
}

interface PublicationCandidateRow {
  publication_id: string;
  scope_id: string;
  scheduled_for: Date | string;
  published_at: Date | string;
  interpretation_id: string;
  interpretation_scope_id: string;
  interpretation_state: string;
  run_id: string;
  run_scope_id: string;
  run_origin: string;
  run_local_date: string | null;
  run_manifest: unknown;
  enrollment_id: string;
  enrollment_scope_id: string;
  enrollment_policy_id: string;
  enrollment_starts_on: string;
  enrollment_ends_before: string | null;
  enrollment_timezone: string;
  enrollment_boundary_digest: string;
  enrollment_adapter_build: string;
  enrollment_rules_version: string;
  enrollment_catalog_version: string;
  policy_source_id: string;
  policy_version: number;
  policy_rights: string;
  policy_trust_class: string;
  source_id: string;
  source_key: string;
  source_store_name: string;
  source_homepage: string;
  source_enabled: boolean;
  market_id: string;
  market_key: string;
  market_country: string;
  market_region: string | null;
  market_display_name: string;
  market_tz: string;
  scope_market_id: string;
  scope_source_id: string;
  scope_locale: string;
  scope_channel: string;
  scope_assortment: string;
  scope_boundary_version: number;
}

interface ObservationCandidateRow {
  observation_id: string;
  observation_interpretation_id: string;
  publication_id: string;
  url: string;
  verified_at: Date | string;
  condition: string;
  terms: string;
  stock: string;
  price_minor: string | null;
  currency: string | null;
  tax: string;
  shipping_minor: string | null;
  match_kind: string;
  listing_source_id: string;
  listing_item_key: string | null;
  listing_source_seller_id: string;
  source_seller_external_key: string | null;
  source_seller_seller_id: string | null;
  seller_id: string;
  seller_key: string;
  seller_name: string;
  board_slug: string | null;
  config_slug: string;
  market_region: string | null;
  source_key: string;
  source_id: string;
  stage_decision: string;
  stage_interpretation_id: string;
  stage_payload: unknown;
}

function iso(value: Date | string, label: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new PublicProjectionError('INVALID_TIMESTAMP', `invalid ${label}`);
  }
  return date.toISOString();
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function minorString(value: string | null, allowZero: boolean): string | null {
  if (value === null) return null;
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  if (!allowZero && BigInt(value) <= 0n) return null;
  return value;
}

function configBoard(config: ReviewedConfig, boardSlug: string, configSlug: string): BoardIdentity | null {
  const board = config.catalog.boards.find(
    (item) => item.slug === boardSlug && item.configSlug === configSlug,
  );
  if (!board) return null;
  const boardConfig = config.catalog.configs.find((item) => item.slug === board.configSlug);
  if (!boardConfig) return null;
  const family = config.catalog.families.find((item) => item.slug === boardConfig.familySlug);
  if (!family) return null;
  const mpnIdentifier = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
  if (!mpnIdentifier) return null;
  return {
    slug: board.slug,
    configSlug: board.configSlug,
    brand: board.brand,
    variant: board.variant,
    revision: board.revision,
    displayMpn: mpnIdentifier.value,
    config: {
      slug: boardConfig.slug,
      familySlug: boardConfig.familySlug,
      vendor: family.vendor,
      model: family.model,
      vramMiB: boardConfig.vramMiB,
      memoryType: boardConfig.memoryType,
      form: boardConfig.form,
    },
  };
}

function publicBoardOrder(config: ReviewedConfig): readonly BoardIdentity[] {
  const result: BoardIdentity[] = [];
  for (const board of config.catalog.boards) {
    const identity = configBoard(config, board.slug, board.configSlug);
    if (identity) result.push(identity);
  }
  return result;
}

function validatePublication(
  row: PublicationCandidateRow,
  config: ReviewedConfig,
  boundaryCache: Map<string, { boundaryDigest: string }>,
): { publicationId: string; scheduledMs: number; publishedMs: number; sourceKey: string } | null {
  const sourceKey = row.source_key;
  if (!Object.hasOwn(config.sources, sourceKey)) return null;
  const source = config.sources[sourceKey]!;
  if (
    row.interpretation_state !== 'accepted' ||
    row.run_origin !== 'live_http' ||
    row.source_enabled !== true
  ) {
    return null;
  }
  if (
    row.scope_id !== row.interpretation_scope_id ||
    row.scope_id !== row.run_scope_id ||
    row.scope_id !== row.enrollment_scope_id ||
    row.scope_market_id !== row.market_id ||
    row.scope_source_id !== row.source_id ||
    row.policy_source_id !== row.source_id
  ) {
    return null;
  }
  if (
    row.market_key !== config.market.key ||
    row.market_country !== config.market.country ||
    row.market_region !== config.market.region ||
    row.market_display_name !== config.market.displayName ||
    row.market_tz !== config.market.tz
  ) {
    return null;
  }
  if (
    row.source_store_name !== source.storeName ||
    row.source_homepage !== source.homepage ||
    row.scope_locale !== source.locale ||
    row.scope_channel !== source.channel ||
    row.scope_assortment !== source.assortment ||
    Number(row.scope_boundary_version) !== source.boundaryVersion
  ) {
    return null;
  }
  if (
    row.policy_version !== source.policyVersion ||
    row.policy_rights !== source.rights ||
    row.policy_trust_class !== source.trustClass
  ) {
    return null;
  }
  let boundary = boundaryCache.get(sourceKey);
  if (!boundary) {
    boundary = config.boundary(sourceKey);
    boundaryCache.set(sourceKey, boundary);
  }
  if (
    row.enrollment_boundary_digest !== boundary.boundaryDigest ||
    row.enrollment_adapter_build !== config.descriptor.adapterBuilds[sourceKey] ||
    row.enrollment_rules_version !== config.rulesVersion ||
    row.enrollment_catalog_version !== config.catalogVersion ||
    row.enrollment_timezone !== config.market.tz
  ) {
    return null;
  }
  if (
    row.run_local_date === null ||
    row.run_local_date < row.enrollment_starts_on ||
    (row.enrollment_ends_before !== null && row.run_local_date >= row.enrollment_ends_before)
  ) {
    return null;
  }
  const manifest = record(row.run_manifest);
  if (!manifest) return null;
  if (
    manifest.boundaryDigest !== row.enrollment_boundary_digest ||
    manifest.adapterBuild !== row.enrollment_adapter_build ||
    manifest.rulesVersion !== row.enrollment_rules_version ||
    manifest.catalogVersion !== row.enrollment_catalog_version ||
    manifest.timezone !== row.enrollment_timezone
  ) {
    return null;
  }
  const scheduled = new Date(row.scheduled_for);
  const published = new Date(row.published_at);
  if (!Number.isFinite(scheduled.getTime()) || !Number.isFinite(published.getTime())) return null;
  return {
    publicationId: row.publication_id,
    scheduledMs: scheduled.getTime(),
    publishedMs: published.getTime(),
    sourceKey,
  };
}

/**
 * Read one reviewed market's historical public projection inside an existing coherent read
 * snapshot. Deployment identity problems fail the projection; invalid publication or offer rows
 * are rejected before selecting the latest accepted live slot. An accepted edition may honestly
 * contain zero eligible offers.
 */
export interface ContributorOffer {
  observationId: string;
  store: { key: string; name: string };
  seller: { key: string; name: string };
  boardSlug: string;
  configSlug: string;
  url: string;
  price: OfferMoneyFact & { tax: PublicTaxLane };
  shipping: OfferMoneyFact | null;
  verifiedAt: string;
  verifiedMs: number;
  freshUntil: string;
}

export interface ContributorSnapshot {
  status: 'snapshot';
  config: ReviewedConfig;
  deploymentKey: string;
  marketKey: ReviewedMarketKey;
  scheduledMs: number;
  asOfMs: number;
  offers: ContributorOffer[];
}

export type ContributorSnapshotOutcome =
  | ContributorSnapshot
  | { status: 'no-publication'; config: ReviewedConfig; marketKey: ReviewedMarketKey }
  | {
      status: 'failed';
      config: ReviewedConfig;
      marketKey: ReviewedMarketKey;
      code: PublicProjectionFailureCode;
    };

/**
 * Read one contributor deployment's applicable accepted state. Publication validity, scope/market
 * identity and observation eligibility semantics are applied per contributor; freshness against the
 * market cut is applied later by composeMarketProjection so all contributors share one cut.
 */
export async function readContributorSnapshotInSnapshot(
  tx: Executor,
  config: ReviewedConfig,
): Promise<
  | ContributorSnapshot
  | { status: 'no-publication'; config: ReviewedConfig; marketKey: ReviewedMarketKey }
> {
  const identity = await getLedgerIdentity(tx);
  if (
    identity.profile !== 'live' ||
    !identity.provisionDigest ||
    identity.provisionDigest !== config.provisionDigest
  ) {
    throw new PublicProjectionError(
      'LEDGER_PROFILE_MISMATCH',
      `${config.deploymentKey} projection requires its reviewed live ledger`,
    );
  }

  const marketRow = await tx
    .selectFrom('market')
    .select(['key', 'country', 'region', 'display_name', 'tz'])
    .where('key', '=', config.market.key)
    .executeTakeFirst();
  if (
    !marketRow ||
    marketRow.country !== config.market.country ||
    marketRow.region !== config.market.region ||
    marketRow.display_name !== config.market.displayName ||
    marketRow.tz !== config.market.tz
  ) {
    throw new PublicProjectionError(
      'MARKET_MISMATCH',
      `${config.market.key} market identity differs from the reviewed deployment`,
    );
  }

  const publicationRows = (
    await sql<PublicationCandidateRow>`
      select p.id::text as publication_id,
             sc.id::text as scope_id,
             p.scheduled_for,
             p.published_at,
             i.id::text as interpretation_id,
             i.scope_id::text as interpretation_scope_id,
             i.state as interpretation_state,
             r.id::text as run_id,
             r.scope_id::text as run_scope_id,
             r.acquisition_origin as run_origin,
             to_char(r.local_date, 'YYYY-MM-DD') as run_local_date,
             r.manifest as run_manifest,
             e.id::text as enrollment_id,
             e.scope_id::text as enrollment_scope_id,
             e.policy_id::text as enrollment_policy_id,
             to_char(e.starts_on, 'YYYY-MM-DD') as enrollment_starts_on,
             case when e.ends_before is null then null
                  else to_char(e.ends_before, 'YYYY-MM-DD') end as enrollment_ends_before,
             e.timezone as enrollment_timezone,
             e.boundary_digest as enrollment_boundary_digest,
             e.adapter_build as enrollment_adapter_build,
             e.rules_version as enrollment_rules_version,
             e.catalog_version as enrollment_catalog_version,
             sp.source_id::text as policy_source_id,
             sp.version as policy_version,
             sp.rights as policy_rights,
             sp.trust_class as policy_trust_class,
             src.id::text as source_id,
             src.key as source_key,
             src.store_name as source_store_name,
             src.homepage as source_homepage,
             src.enabled as source_enabled,
             m.id::text as market_id,
             m.key as market_key,
             m.country as market_country,
             m.region as market_region,
             m.display_name as market_display_name,
             m.tz as market_tz,
             sc.market_id::text as scope_market_id,
             sc.source_id::text as scope_source_id,
             sc.locale as scope_locale,
             sc.channel as scope_channel,
             sc.assortment as scope_assortment,
             sc.boundary_version as scope_boundary_version
      from publication p
      join interpretation i on i.id = p.interpretation_id
      join run r on r.id = i.run_id
      join daily_enrollment e on e.id = r.enrollment_id
      join source_policy sp on sp.id = e.policy_id
      join scope sc on sc.id = p.scope_id
      join market m on m.id = sc.market_id
      join source src on src.id = sc.source_id
      where p.superseded_at is null
        and i.state = 'accepted'
      order by p.published_at desc, p.id asc
    `.execute(tx)
  ).rows;

  const boundaryCache = new Map<string, { boundaryDigest: string }>();
  const candidates = publicationRows
    .map((row) => ({ row, selected: validatePublication(row, config, boundaryCache) }))
    .filter(
      (entry): entry is { row: PublicationCandidateRow; selected: NonNullable<ReturnType<typeof validatePublication>> } =>
        entry.selected !== null,
    );
  if (candidates.length === 0) {
    return { status: 'no-publication', config, marketKey: config.marketKey };
  }

  const latestSlotMs = Math.max(...candidates.map((entry) => entry.selected.scheduledMs));
  const selectedRows = candidates.filter((entry) => entry.selected.scheduledMs === latestSlotMs);
  const asOfMs = Math.max(...selectedRows.map((entry) => entry.selected.publishedMs));
  const selectedPublicationIds = [...new Set(selectedRows.map((entry) => entry.selected.publicationId))];

  const observationRows = (
    await sql<ObservationCandidateRow>`
      select o.id::text as observation_id,
             o.interpretation_id::text as observation_interpretation_id,
             p.id::text as publication_id,
             o.url,
             o.verified_at,
             o.condition,
             o.terms,
             o.stock,
             o.price_minor::text as price_minor,
             o.currency,
             o.tax,
             o.shipping_minor::text as shipping_minor,
             o.match_kind,
             l.source_id::text as listing_source_id,
             l.item_key as listing_item_key,
             l.source_seller_id::text as listing_source_seller_id,
             ss.external_key as source_seller_external_key,
             ss.seller_id::text as source_seller_seller_id,
             s.id::text as seller_id,
             s.key as seller_key,
             s.display_name as seller_name,
             b.slug as board_slug,
             cfg.slug as config_slug,
             m.region as market_region,
             src.key as source_key,
             src.id::text as source_id,
             st.decision as stage_decision,
             st.interpretation_id::text as stage_interpretation_id,
             st.payload as stage_payload
      from observation o
      join interpretation i on i.id = o.interpretation_id
      join publication p on p.interpretation_id = i.id
      join run r on r.id = i.run_id
      join scope sc on sc.id = p.scope_id
      join source src on src.id = sc.source_id
      join market m on m.id = sc.market_id
      join seller s on s.id = o.seller_id
      join listing l on l.id = o.listing_id
      join source_seller ss on ss.id = l.source_seller_id
      join gpu_config cfg on cfg.id = o.config_id
      left join board b on b.id = o.board_id
      join stage st on st.id = o.stage_id
      where p.id = any(${selectedPublicationIds}::bigint[])
        and p.interpretation_id = o.interpretation_id
        and src.id = l.source_id
      order by o.id asc
    `.execute(tx)
  ).rows;

  const boardsIdentity = publicBoardOrder(config);
  const boardByIdentity = new Map(
    boardsIdentity.map((board) => [`${board.configSlug}|${board.slug}`, board]),
  );
  const offers: ContributorOffer[] = [];
  const seenOfferKeys = new Set<string>();

  for (const row of observationRows) {
    if (row.observation_interpretation_id !== row.stage_interpretation_id) continue;
    if (row.stage_decision !== 'accepted') continue;
    if (row.match_kind !== 'board' || row.board_slug === null) continue;
    if (!Object.hasOwn(config.sources, row.source_key)) continue;
    const source = config.sources[row.source_key]!;
    if (row.listing_source_id !== row.source_id) continue;
    if (row.source_seller_seller_id !== row.seller_id) continue;
    if (row.source_seller_external_key !== source.sellerKey) continue;
    if (row.seller_key !== `${row.source_key}:${source.sellerKey}`) continue;
    const sellerName = row.seller_name.trim();
    if (!sellerName) continue;

    const board = boardByIdentity.get(`${row.config_slug}|${row.board_slug}`);
    if (!board) continue;
    const trackedItem = source.items.find(
      (item) =>
        item.boardSlug === board.slug &&
        item.configSlug === board.configSlug &&
        item.productId === row.listing_item_key,
    );
    if (!trackedItem) continue;

    const candidatePayload = record(row.stage_payload);
    const candidate = record(candidatePayload?.candidate);
    if (!candidate) continue;
    if (candidate.itemKey !== trackedItem.productId) continue;
    if (
      config.deploymentKey === 'ru-moscow-r5'
        ? candidate.listingKey !== trackedItem.key && candidate.listingKey !== trackedItem.productId
        : candidate.listingKey !== trackedItem.key
    ) {
      continue;
    }
    if (candidate.sellerKey !== source.sellerKey) continue;
    if (typeof candidate.url !== 'string' || candidate.url !== trackedItem.url) continue;
    if (typeof candidate.mpn !== 'string') continue;
    if (normalizeMpn(candidate.mpn) !== normalizeMpn(board.displayMpn)) continue;
    if (row.url !== trackedItem.url) continue;
    if (validatePublicProductUrl(row.url, row.source_key) !== trackedItem.url) continue;

    const regionEvidence = typeof candidate.regionEvidence === 'string' ? candidate.regionEvidence : '';
    const rawAttrs = record(candidate.attrs) ?? {};
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawAttrs)) {
      if (typeof value === 'string') attrs[key] = value;
    }
    if (!config.descriptor.validateRegionEvidence(regionEvidence, attrs, row.market_region).ok) {
      continue;
    }

    if (row.condition !== 'new' || row.terms !== 'regular' || row.stock !== 'in_stock') continue;
    if (row.currency !== config.currency || !TAXES.has(row.tax)) continue;
    const priceMinor = minorString(row.price_minor, false);
    if (priceMinor === null) continue;
    const shippingMinor = row.shipping_minor === null ? null : minorString(row.shipping_minor, true);
    if (row.shipping_minor !== null && shippingMinor === null) continue;
    const verifiedAt = iso(row.verified_at, 'verification time');
    const verifiedMs = Date.parse(verifiedAt);

    const offerKey = `${row.observation_id}`;
    if (seenOfferKeys.has(offerKey)) continue;
    seenOfferKeys.add(offerKey);

    const sellerKey = source.sellerKey === row.source_key ? row.source_key : row.seller_key;
    offers.push({
      observationId: row.observation_id,
      store: { key: row.source_key, name: source.storeName },
      seller: { key: sellerKey, name: sellerName },
      boardSlug: board.slug,
      configSlug: board.configSlug,
      url: trackedItem.url,
      price: { minor: priceMinor, currency: row.currency, tax: row.tax as PublicTaxLane },
      shipping:
        shippingMinor === null
          ? null
          : { minor: shippingMinor, currency: row.currency },
      verifiedAt,
      verifiedMs,
      freshUntil: new Date(verifiedMs + FRESHNESS_MS).toISOString(),
    });
  }

  return {
    status: 'snapshot',
    config,
    deploymentKey: config.deploymentKey,
    marketKey: config.marketKey,
    scheduledMs: latestSlotMs,
    asOfMs,
    offers,
  };
}

/**
 * Compose one market projection at a single market cut from independently read contributor
 * snapshots (one per active deployment). No separately classified terminal sheets are concatenated:
 * offers are merged onto the canonical original catalog identity and re-classified once.
 */
export function composeMarketProjection(
  snapshots: readonly ContributorSnapshot[],
  baseConfig: ReviewedConfig,
): MarketProjectionOutcome {
  if (snapshots.length === 0) {
    return { status: 'no-publication', marketKey: baseConfig.marketKey };
  }
  const maxScheduledMs = Math.max(...snapshots.map((snapshot) => snapshot.scheduledMs));
  const atLatestSlot = snapshots.filter((snapshot) => snapshot.scheduledMs === maxScheduledMs);
  const marketAsOfMs = Math.max(...atLatestSlot.map((snapshot) => snapshot.asOfMs));
  const asOf = iso(new Date(marketAsOfMs), 'publication time');

  const boardsIdentity = publicBoardOrder(baseConfig);
  const boardBySlug = new Map(boardsIdentity.map((board) => [board.slug, board]));
  const offerFactsByBoard = new Map<string, OfferFact[]>();
  const seenOffers = new Set<string>();

  for (const snapshot of snapshots) {
    for (const offer of snapshot.offers) {
      // R5 overlap only: offers map onto the original market catalog; a future admitted
      // board outside that catalog needs explicit reviewed catalog/market-cut work.
      const board = boardBySlug.get(offer.boardSlug);
      if (!board || board.configSlug !== offer.configSlug) continue;
      // Existing historical eligibility freshness semantics at the shared market cut.
      if (offer.verifiedMs > marketAsOfMs || marketAsOfMs >= offer.verifiedMs + FRESHNESS_MS) continue;
      const dedupeKey = `${snapshot.deploymentKey}:${offer.observationId}:${offer.store.key}:${offer.url}`;
      if (seenOffers.has(dedupeKey)) continue;
      seenOffers.add(dedupeKey);
      const list = offerFactsByBoard.get(board.slug) ?? [];
      list.push({
        store: offer.store,
        seller: offer.seller,
        board: { slug: board.slug, configSlug: board.configSlug, displayMpn: board.displayMpn },
        url: offer.url,
        price: offer.price,
        shipping: offer.shipping,
        condition: 'new',
        terms: 'regular',
        verifiedAt: offer.verifiedAt,
        freshUntil: offer.freshUntil,
      });
      offerFactsByBoard.set(board.slug, list);
    }
  }

  const projectedBoards: BoardProjection[] = boardsIdentity.map((board) => {
    const offers = offerFactsByBoard.get(board.slug) ?? [];
    const laneMap = new Map<string, OfferFact[]>();
    for (const offer of offers) {
      const laneKey = JSON.stringify([offer.price.currency, offer.price.tax, offer.condition, offer.terms]);
      const lane = laneMap.get(laneKey) ?? [];
      lane.push(offer);
      laneMap.set(laneKey, lane);
    }
    const lanes: OfferLane[] = [];
    for (const laneOffers of laneMap.values()) {
      laneOffers.sort((left, right) => {
        const minorDiff = BigInt(left.price.minor) - BigInt(right.price.minor);
        if (minorDiff !== 0n) return minorDiff > 0n ? 1 : -1;
        return left.store.key.localeCompare(right.store.key) || left.url.localeCompare(right.url);
      });
      const first = laneOffers[0]!;
      const sellersByKey = new Map<string, { key: string; name: string }>();
      for (const offer of laneOffers) {
        if (!sellersByKey.has(offer.seller.key)) {
          sellersByKey.set(offer.seller.key, { key: offer.seller.key, name: offer.seller.name });
        }
      }
      const sellers = [...sellersByKey.values()].sort((left, right) => left.key.localeCompare(right.key));
      lanes.push({
        currency: first.price.currency,
        tax: first.price.tax,
        condition: 'new',
        terms: 'regular',
        offers: laneOffers,
        sellers,
        comparable: sellers.length >= 2,
      });
    }
    lanes.sort((left, right) =>
      JSON.stringify([left.currency, left.tax]).localeCompare(
        JSON.stringify([right.currency, right.tax]),
      ),
    );

    const eligibleSources = new Set(offers.map((offer) => offer.store.key));
    const sources: BoardSourceCoverage[] = [];
    const seenSourceKeys = new Set<string>();
    for (const snapshot of snapshots) {
      for (const sourceKey of snapshot.config.sourceKeys) {
        if (seenSourceKeys.has(sourceKey)) continue;
        if (!Object.hasOwn(snapshot.config.sources, sourceKey)) continue;
        const source = snapshot.config.sources[sourceKey]!;
        const tracked = source.items.some(
          (item) => item.boardSlug === board.slug && item.configSlug === board.configSlug,
        );
        if (!tracked) continue;
        seenSourceKeys.add(sourceKey);
        sources.push({
          sourceKey,
          storeName: source.storeName,
          sellerKey: source.sellerKey,
          state: eligibleSources.has(sourceKey) ? 'eligible' : 'tracked-without-eligible-offer',
        });
      }
    }

    const classification: BoardClassification = lanes.some((lane) => lane.comparable)
      ? 'comparison'
      : lanes.length > 0
        ? 'priced'
        : 'empty';
    return { board, sources, lanes, classification };
  });

  const ranked: readonly BoardClassification[] = ['comparison', 'priced', 'empty'];
  const boards = ranked.flatMap((classification) =>
    projectedBoards.filter((board) => board.classification === classification),
  );
  const offerCount = boards.reduce(
    (total, board) => total + board.lanes.reduce((laneTotal, lane) => laneTotal + lane.offers.length, 0),
    0,
  );

  return {
    status: 'edition',
    marketKey: baseConfig.marketKey,
    projection: {
      kind: 'historical',
      market: {
        key: baseConfig.marketKey,
        country: baseConfig.market.country,
        region: baseConfig.market.region,
        displayName: baseConfig.market.displayName,
        timezone: baseConfig.market.tz,
        tz: baseConfig.market.tz,
        currency: baseConfig.currency,
      },
      asOf,
      boards,
      offerCount,
    },
  };
}

/** Read one market projection (single contributor compatibility) inside a coherent snapshot. */
export async function readMarketProjectionInSnapshot(
  tx: Executor,
  config: ReviewedConfig,
): Promise<MarketProjectionOutcome> {
  const snapshot = await readContributorSnapshotInSnapshot(tx, config);
  if (snapshot.status === 'no-publication') {
    return { status: 'no-publication', marketKey: config.marketKey };
  }
  return composeMarketProjection([snapshot], config);
}

/** Load one contributor snapshot inside one short repeatable-read snapshot. */
export async function loadContributorSnapshot(
  db: Db,
  config: ReviewedConfig,
): Promise<ContributorSnapshotOutcome> {
  try {
    return await withReadSnapshot(db, (tx) => readContributorSnapshotInSnapshot(tx, config));
  } catch (error) {
    if (error instanceof PublicProjectionError) {
      if (error.code === 'INVALID_TIMESTAMP') {
        return { status: 'failed', config, marketKey: config.marketKey, code: 'READ_FAILED' };
      }
      return { status: 'failed', config, marketKey: config.marketKey, code: error.code };
    }
    return { status: 'failed', config, marketKey: config.marketKey, code: 'READ_FAILED' };
  }
}

/** Load one market projection inside one short repeatable-read snapshot. */
export async function loadMarketProjection(
  db: Db,
  config: ReviewedConfig,
): Promise<MarketProjectionOutcome> {
  try {
    return await withReadSnapshot(db, (tx) => readMarketProjectionInSnapshot(tx, config));
  } catch (error) {
    if (error instanceof PublicProjectionError) {
      if (error.code === 'INVALID_TIMESTAMP') {
        return { status: 'failed', marketKey: config.marketKey, code: 'READ_FAILED' };
      }
      return { status: 'failed', marketKey: config.marketKey, code: error.code };
    }
    return { status: 'failed', marketKey: config.marketKey, code: 'READ_FAILED' };
  }
}

export async function loadMarketProjectionFromUrl(
  databaseUrl: string,
  options: { marketKey?: string; rootDir?: string } = {},
): Promise<MarketProjectionOutcome> {
  const marketKey = resolveReviewedMarketKey(options.marketKey);
  const config = await loadReviewedConfig({
    marketKey,
    ...(options.rootDir !== undefined ? { rootDir: options.rootDir } : {}),
  });
  const db = createDb(databaseUrl, { connectionTimeoutMillis: 20000, queryTimeoutMillis: 30000 });
  try {
    return await loadMarketProjection(db, config);
  } finally {
    await closeDb(db);
  }
}
