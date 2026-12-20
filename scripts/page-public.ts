import { mkdir, writeFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.js';
import { getLedgerIdentity } from '../src/domain/profile-guard.js';
import { validatePublicProductUrl } from '../src/domain/public-link.js';
import { loadReviewedConfig } from '../src/domain/reviewed-config.js';
import { boards, market, type Store } from '../src/public-page/catalog.js';
import type {
  BoardSection,
  HistoricalEdition,
  PublishedGroup,
  PublishedOffer,
} from '../src/public-page/edition.js';
import { renderPriceSheet } from '../src/public-page/render.js';

const FRESHNESS_HOURS = 36;
const FRESHNESS_MS = FRESHNESS_HOURS * 60 * 60 * 1000;
const TAXES = new Set(['included', 'excluded', 'unknown']);

type PublicationRow = {
  publication_id: string;
  scheduled_for: Date | string;
  published_at: Date | string;
  interpretation_id: string;
  source_key: string;
};

type ObservationRow = {
  observation_id: string;
  url: string;
  verified_at: Date | string;
  condition: string;
  terms: string;
  stock: string;
  price_minor: string;
  currency: string;
  tax: string;
  shipping_minor: string | null;
  match_kind: string;
  source_key: string;
  seller_name: string | null;
  seller_key: string | null;
  board_slug: string | null;
  config_slug: string | null;
};

function iso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid timestamp: ${String(value)}`);
  return date.toISOString();
}

function minorString(value: string | null): string | null {
  return value !== null && /^(0|[1-9]\d*)$/.test(value) ? value : null;
}

if (process.argv.length !== 2) throw new Error('page:public takes no arguments');
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error('DATABASE_URL is required for page:public');
const config = await loadReviewedConfig();
const db = createDb(databaseUrl, { connectionTimeoutMillis: 20000, queryTimeoutMillis: 30000 });
try {
  const identity = await getLedgerIdentity(db);
  if (identity.profile !== 'live' || !identity.provisionDigest || identity.provisionDigest !== config.provisionDigest) {
    throw new Error('page:public requires the reviewed live ledger');
  }

  const publications = (
    await sql<PublicationRow>`
      select p.id::text as publication_id,
             p.scheduled_for,
             p.published_at,
             p.interpretation_id::text as interpretation_id,
             src.key as source_key
      from publication p
      join interpretation i on i.id = p.interpretation_id
      join run r on r.id = i.run_id
      join daily_enrollment e on e.id = r.enrollment_id
      join scope sc on sc.id = p.scope_id
      join source src on src.id = sc.source_id
      where p.superseded_at is null
        and i.state = 'accepted'
        and r.acquisition_origin = 'live_http'
        and src.enabled = true
        and r.local_date >= e.starts_on
        and (e.ends_before is null or r.local_date < e.ends_before)
        and r.manifest->>'boundaryDigest' = e.boundary_digest
        and r.manifest->>'adapterBuild' = e.adapter_build
        and r.manifest->>'rulesVersion' = e.rules_version
        and r.manifest->>'catalogVersion' = e.catalog_version
      order by p.published_at desc, p.id asc
    `.execute(db)
  ).rows;
  if (publications.length === 0) throw new Error('no active accepted live publication to export');

  const latestSlot = Math.max(...publications.map((row) => new Date(row.scheduled_for).getTime()));
  const active = publications.filter((row) => new Date(row.scheduled_for).getTime() === latestSlot);
  const asOf = iso(
    new Date(Math.max(...active.map((row) => new Date(row.published_at).getTime()))),
  );

  const observations = (
    await sql<ObservationRow>`
      select o.id::text as observation_id,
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
             src.key as source_key,
             s.display_name as seller_name,
             s.key as seller_key,
             b.slug as board_slug,
             cfg.slug as config_slug
      from observation o
      join interpretation i on i.id = o.interpretation_id
      join publication p on p.interpretation_id = i.id
      join run r on r.id = i.run_id
      join daily_enrollment e on e.id = r.enrollment_id
      join scope sc on sc.id = p.scope_id
      join source src on src.id = sc.source_id
      left join seller s on s.id = o.seller_id
      left join board b on b.id = o.board_id
      left join gpu_config cfg on cfg.id = o.config_id
      left join stage st on st.id = o.stage_id
      where p.superseded_at is null
        and i.state = 'accepted'
        and r.acquisition_origin = 'live_http'
        and src.enabled = true
        and r.local_date >= e.starts_on
        and (e.ends_before is null or r.local_date < e.ends_before)
        and r.manifest->>'boundaryDigest' = e.boundary_digest
        and r.manifest->>'adapterBuild' = e.adapter_build
        and r.manifest->>'rulesVersion' = e.rules_version
        and r.manifest->>'catalogVersion' = e.catalog_version
        and p.scheduled_for = ${new Date(latestSlot).toISOString()}::timestamptz
        and (st.id is null or st.decision = 'accepted')
      order by o.id asc
    `.execute(db)
  ).rows;

  const asOfMs = new Date(asOf).getTime();
  const rows: PublishedOffer[] = [];
  for (const row of observations) {
    const priceMinor = minorString(row.price_minor);
    if (priceMinor === null || BigInt(priceMinor) <= 0n) continue;
    if (row.condition !== 'new' || row.terms !== 'regular' || row.stock !== 'in_stock') continue;
    if (row.match_kind !== 'board' || row.currency !== 'RUB' || !TAXES.has(row.tax)) continue;
    const storeKey = row.source_key;
    if (storeKey !== 'regard' && storeKey !== 'citilink') continue;
    const board = boards.find(
      (item) => item.boardSlug === row.board_slug && item.configSlug === row.config_slug,
    );
    if (!board) continue;
    const url = validatePublicProductUrl(row.url, storeKey);
    if (!url) continue;
    const verifiedMs = new Date(row.verified_at).getTime();
    if (!Number.isFinite(verifiedMs) || verifiedMs > asOfMs || asOfMs >= verifiedMs + FRESHNESS_MS) continue;
    const sellerName = row.seller_name?.trim();
    if (!sellerName) continue;
    const sellerKey =
      row.seller_key === `${storeKey}:${storeKey}` || !row.seller_key?.trim()
        ? storeKey
        : row.seller_key;
    const shippingMinor = row.shipping_minor === null ? null : minorString(row.shipping_minor);
    if (row.shipping_minor !== null && shippingMinor === null) continue;
    rows.push({
      store: { key: storeKey as Store['key'] },
      seller: { key: sellerKey, name: sellerName },
      config: { slug: board.configSlug },
      board: { slug: board.boardSlug },
      match: 'board',
      marketKey: market.key,
      url,
      price: { minor: priceMinor, currency: row.currency, tax: row.tax as PublishedGroup['tax'] },
      shipping: shippingMinor === null ? null : { minor: shippingMinor, currency: row.currency },
      verifiedAt: iso(row.verified_at),
    });
  }
  if (rows.length === 0) throw new Error('no eligible public observations in the latest live publication');

  const byBoard = new Map<string, Map<string, PublishedOffer[]>>();
  for (const offer of rows) {
    const laneKey = JSON.stringify([
      offer.price.currency,
      offer.price.tax,
      'new',
      'regular',
    ]);
    let lanes = byBoard.get(offer.board.slug);
    if (!lanes) {
      lanes = new Map<string, PublishedOffer[]>();
      byBoard.set(offer.board.slug, lanes);
    }
    const lane = lanes.get(laneKey) ?? [];
    lane.push(offer);
    lanes.set(laneKey, lane);
  }
  const sections: BoardSection[] = [];
  for (const board of boards) {
    const lanes = byBoard.get(board.boardSlug);
    if (!lanes) continue;
    const groups: PublishedGroup[] = [];
    for (const offers of lanes.values()) {
      offers.sort((left, right) => {
        const minorDiff = BigInt(left.price.minor) - BigInt(right.price.minor);
        if (minorDiff !== 0n) return minorDiff > 0n ? 1 : -1;
        return left.store.key.localeCompare(right.store.key) || left.url.localeCompare(right.url);
      });
      const first = offers[0]!;
      groups.push({
        currency: first.price.currency,
        tax: first.price.tax,
        condition: 'new',
        terms: 'regular',
        offers,
      });
    }
    groups.sort((left, right) =>
      JSON.stringify([left.currency, left.tax]).localeCompare(JSON.stringify([right.currency, right.tax])),
    );
    sections.push({
      scope: { comparisonLevel: 'board', configSlug: board.configSlug, boardSlug: board.boardSlug },
      groups,
    });
  }

  const generatedAt = new Date().toISOString();
  if (new Date(generatedAt).getTime() < asOfMs) throw new Error('generatedAt precedes asOf');
  const edition: HistoricalEdition = {
    kind: 'historical',
    marketKey: market.key,
    asOf,
    generatedAt,
    sections,
  };
  const document = renderPriceSheet(edition);
  const directory = new URL('../.local/public-page/', import.meta.url);
  const output = new URL('index.html', directory);
  await mkdir(directory, { recursive: true });
  await writeFile(output, document, 'utf8');
  console.log(`.local/public-page/index.html (${rows.length} published offers; asOf ${asOf})`);
} finally {
  await closeDb(db);
}
