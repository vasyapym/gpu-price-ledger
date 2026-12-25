import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_FRESHNESS_HOURS } from '../domain/query.js';
import { validatePublicProductUrl } from '../domain/public-link.js';
import { loadMarketConfig, type MarketConfig } from '../domain/market-config.js';
import {
  REVIEWED_MARKET_KEYS,
  type ReviewedMarketKey,
} from '../domain/reviewed-config.js';
import type { ContributorOffer, ContributorSnapshot, PublicTaxLane } from './market-projection.js';

export const MANUAL_OFFERS_REL_PATH = 'data/manual-offers.json';
export const MANUAL_OFFERS_VERSION = 1;

const FRESHNESS_MS = DEFAULT_FRESHNESS_HOURS * 60 * 60 * 1000;
const TAXES: readonly PublicTaxLane[] = ['included', 'excluded', 'unknown'];
const MINOR_PATTERN = /^(0|[1-9]\d*)$/;
const MANUAL_STORE_KEY = /^manual:[a-z0-9][a-z0-9-]*$/;

export interface ManualOfferRecord {
  id: string;
  market: ReviewedMarketKey;
  boardSlug: string;
  configSlug: string;
  storeKey: string;
  storeName: string;
  sellerName: string | null;
  url: string;
  priceMinor: string;
  currency: string;
  tax: PublicTaxLane;
  shippingMinor: string | null;
  verifiedAt: string;
  note?: string;
}

export interface ManualOfferDocument {
  version: typeof MANUAL_OFFERS_VERSION;
  offers: ManualOfferRecord[];
}

export function emptyManualOfferDocument(): ManualOfferDocument {
  return { version: MANUAL_OFFERS_VERSION, offers: [] };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isMarket(value: unknown): value is ReviewedMarketKey {
  return typeof value === 'string' && (REVIEWED_MARKET_KEYS as readonly string[]).includes(value);
}

function validMinor(value: unknown, allowZero: boolean): value is string {
  if (typeof value !== 'string' || !MINOR_PATTERN.test(value)) return false;
  if (!allowZero && BigInt(value) <= 0n) return false;
  return BigInt(value) <= 9223372036854775807n;
}

export function validateManualOfferRecord(
  raw: unknown,
  config: MarketConfig,
  index: number,
): ManualOfferRecord {
  const value = record(raw);
  const where = `manual offer ${index + 1}`;
  if (!value) throw new Error(`${where} must be an object`);
  if (typeof value.id !== 'string' || value.id.trim().length === 0 || value.id.length > 200) {
    throw new Error(`${where}: id must be a non-empty string`);
  }
  if (!isMarket(value.market) || value.market !== config.marketKey) {
    throw new Error(`${where}: market must be ${config.marketKey}`);
  }
  if (typeof value.boardSlug !== 'string' || typeof value.configSlug !== 'string') {
    throw new Error(`${where}: boardSlug and configSlug are required`);
  }
  const board = config.catalog.boards.find(
    (item) => item.slug === value.boardSlug && item.configSlug === value.configSlug,
  );
  if (!board) throw new Error(`${where}: board does not belong to the reviewed ${config.marketKey} catalog`);
  if (typeof value.storeKey !== 'string' || !MANUAL_STORE_KEY.test(value.storeKey)) {
    throw new Error(`${where}: storeKey must match manual:<slug>`);
  }
  if (typeof value.storeName !== 'string' || value.storeName.trim().length === 0 || value.storeName.length > 120) {
    throw new Error(`${where}: storeName is required`);
  }
  let sellerName: string | null = null;
  if (value.sellerName !== null && value.sellerName !== undefined) {
    if (typeof value.sellerName !== 'string' || value.sellerName.trim().length === 0 || value.sellerName.length > 120) {
      throw new Error(`${where}: sellerName must be a non-empty string or null`);
    }
    sellerName = value.sellerName.trim();
  }
  const url = validatePublicProductUrl(value.url);
  if (url === null || url !== value.url) {
    throw new Error(`${where}: url must be a valid https product URL`);
  }
  if (!validMinor(value.priceMinor, false)) {
    throw new Error(`${where}: priceMinor must be a positive integer minor-unit string`);
  }
  if (value.currency !== config.currency) {
    throw new Error(`${where}: currency must be ${config.currency}`);
  }
  if (typeof value.tax !== 'string' || !(TAXES as readonly string[]).includes(value.tax)) {
    throw new Error(`${where}: tax must be included, excluded or unknown`);
  }
  let shippingMinor: string | null = null;
  if (value.shippingMinor !== null && value.shippingMinor !== undefined) {
    if (!validMinor(value.shippingMinor, true)) {
      throw new Error(`${where}: shippingMinor must be a non-negative integer minor-unit string or null`);
    }
    shippingMinor = value.shippingMinor;
  }
  const verifiedMs = typeof value.verifiedAt === 'string' ? Date.parse(value.verifiedAt) : Number.NaN;
  if (!Number.isFinite(verifiedMs)) {
    throw new Error(`${where}: verifiedAt must be a valid timestamp`);
  }
  let note: string | undefined;
  if (value.note !== undefined) {
    if (typeof value.note !== 'string' || value.note.length > 500) {
      throw new Error(`${where}: note must be a string up to 500 characters`);
    }
    note = value.note;
  }
  return {
    id: value.id,
    market: value.market,
    boardSlug: board.slug,
    configSlug: board.configSlug,
    storeKey: value.storeKey,
    storeName: value.storeName.trim(),
    sellerName,
    url,
    priceMinor: value.priceMinor,
    currency: value.currency,
    tax: value.tax as PublicTaxLane,
    shippingMinor,
    verifiedAt: new Date(verifiedMs).toISOString(),
    ...(note !== undefined ? { note } : {}),
  };
}

export function validateManualOfferDocument(
  raw: unknown,
  configs: Partial<Record<ReviewedMarketKey, MarketConfig>>,
): ManualOfferDocument {
  const doc = record(raw);
  if (!doc) throw new Error('manual offers file must contain a JSON object');
  if (doc.version !== MANUAL_OFFERS_VERSION) {
    throw new Error(`manual offers file version must be ${MANUAL_OFFERS_VERSION}`);
  }
  if (!Array.isArray(doc.offers)) throw new Error('manual offers file must contain an offers array');
  const offers: ManualOfferRecord[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < doc.offers.length; index += 1) {
    const rawEntry = record(doc.offers[index]);
    if (!rawEntry) throw new Error(`manual offer ${index + 1} must be an object`);
    const entryMarket = rawEntry.market;
    if (!isMarket(entryMarket)) throw new Error(`manual offer ${index + 1}: unknown market`);
    const config = configs[entryMarket];
    if (!config) throw new Error(`manual offer ${index + 1}: no reviewed config for ${entryMarket}`);
    const entry = validateManualOfferRecord(doc.offers[index], config, index);
    if (ids.has(entry.id)) throw new Error(`manual offer ${index + 1}: duplicate id ${entry.id}`);
    ids.add(entry.id);
    offers.push(entry);
  }
  return { version: MANUAL_OFFERS_VERSION, offers };
}

export async function readManualOfferDocument(
  filePath: string,
  configs: Partial<Record<ReviewedMarketKey, MarketConfig>>,
): Promise<ManualOfferDocument> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') {
      return emptyManualOfferDocument();
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('manual offers file is not valid JSON');
  }
  return validateManualOfferDocument(parsed, configs);
}

async function allMarketConfigs(rootDir: string): Promise<Record<ReviewedMarketKey, MarketConfig>> {
  const entries = await Promise.all(
    REVIEWED_MARKET_KEYS.map(
      async (marketKey) => [marketKey, await loadMarketConfig(marketKey)] as const,
    ),
  );
  return Object.fromEntries(entries) as Record<ReviewedMarketKey, MarketConfig>;
}

export async function loadManualOffers(
  rootDir: string,
  config: MarketConfig,
): Promise<ManualOfferRecord[]> {
  const configs = await allMarketConfigs(rootDir);
  const doc = await readManualOfferDocument(path.join(rootDir, MANUAL_OFFERS_REL_PATH), configs);
  return doc.offers.filter((offer) => offer.market === config.marketKey);
}

/**
 * Turn validated manual records into one contributor snapshot for the common market cut.
 * Existing accepted publications keep their own clocks; a manual record advances the market
 * cut to its verification time and its own freshness is evaluated by the normal 36 h rule.
 */
export function manualOffersSnapshot(
  baseConfig: MarketConfig,
  records: readonly ManualOfferRecord[],
  existingSnapshots: readonly ContributorSnapshot[],
): ContributorSnapshot | null {
  const offers: ContributorOffer[] = [];
  const seen = new Set<string>();
  for (const entry of records) {
    if (entry.market !== baseConfig.marketKey) continue;
    const board = baseConfig.catalog.boards.find(
      (item) => item.slug === entry.boardSlug && item.configSlug === entry.configSlug,
    );
    if (!board) continue;
    const verifiedMs = Date.parse(entry.verifiedAt);
    if (!Number.isFinite(verifiedMs)) continue;
    const observationId = `manual:${entry.id}`;
    if (seen.has(observationId)) continue;
    seen.add(observationId);
    const sellerKey =
      entry.sellerName !== null && entry.sellerName !== entry.storeName
        ? `${entry.storeKey}:seller`
        : entry.storeKey;
    const sellerName = entry.sellerName ?? entry.storeName;
    const verifiedAt = new Date(verifiedMs).toISOString();
    offers.push({
      observationId,
      store: { key: entry.storeKey, name: entry.storeName },
      seller: { key: sellerKey, name: sellerName },
      boardSlug: board.slug,
      configSlug: board.configSlug,
      url: entry.url,
      price: { minor: entry.priceMinor, currency: entry.currency, tax: entry.tax },
      shipping:
        entry.shippingMinor === null
          ? null
          : { minor: entry.shippingMinor, currency: entry.currency },
      verifiedAt,
      verifiedMs,
      freshUntil: new Date(verifiedMs + FRESHNESS_MS).toISOString(),
    });
  }
  if (offers.length === 0) return null;
  const scheduledMs =
    existingSnapshots.length > 0
      ? Math.max(...existingSnapshots.map((snapshot) => snapshot.scheduledMs))
      : Math.max(...offers.map((offer) => offer.verifiedMs));
  const asOfMs = Math.max(
    ...existingSnapshots.map((snapshot) => snapshot.asOfMs),
    ...offers.map((offer) => offer.verifiedMs),
  );
  return {
    status: 'snapshot',
    config: baseConfig,
    deploymentKey: baseConfig.deploymentKey,
    marketKey: baseConfig.marketKey,
    scheduledMs,
    asOfMs,
    offers,
  };
}
