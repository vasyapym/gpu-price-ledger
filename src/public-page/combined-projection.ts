import path from 'node:path';
import { closeDb, createDb, type Db } from '../db.js';
import { loadMarketConfig, resolveMarketKey } from '../domain/market-config.js';
import {
  MARKETS,
  MARKET_KEYS,
  type Market,
  type MarketDatabaseUrls,
  type MarketKey,
} from '../markets.js';
import {
  composeMarketProjection,
  loadContributorSnapshot,
  type ContributorSnapshot,
  type MarketProjection,
  type MarketProjectionOutcome,
} from './market-projection.js';
import { loadManualOffers, manualOffersSnapshot } from './manual-offers.js';

/** Public sheet order: United States first, Moscow second, independent of selector direction. */
export const PUBLIC_SHEET_MARKET_ORDER: readonly MarketKey[] = MARKET_KEYS;

export type CombinedProjectionFailureCode =
  | 'DATABASE_URL_REQUIRED'
  | 'DATABASE_URL_INVALID'
  | 'DUPLICATE_DATABASE_URL'
  | 'MARKET_PROJECTION_FAILED';

export type CombinedProjectionOutcome =
  | {
      readonly status: 'ready';
      readonly selectedMarketKey: MarketKey;
      readonly markets: readonly [MarketProjection, MarketProjection];
    }
  | {
      readonly status: 'not-ready';
      readonly selectedMarketKey: MarketKey;
      readonly markets: readonly MarketProjectionOutcome[];
    }
  | {
      readonly status: 'failed';
      readonly selectedMarketKey: MarketKey;
      readonly code: CombinedProjectionFailureCode;
      readonly message: string;
      readonly markets: readonly MarketProjectionOutcome[];
    };

const DATABASE_URL_PATTERN = /^postgres(?:ql)?:\/\//i;

export type ValidatedMarketUrlsResult =
  | { readonly ok: true; readonly urls: Readonly<Record<MarketKey, string>> }
  | {
      readonly ok: false;
      readonly code: Exclude<CombinedProjectionFailureCode, 'MARKET_PROJECTION_FAILED'>;
      readonly message: string;
    };

export function validateMarketDatabaseUrls(input: MarketDatabaseUrls): ValidatedMarketUrlsResult {
  const urls = {} as Record<MarketKey, string>;
  const seen = new Map<string, Market>();
  for (const market of MARKETS) {
    const raw = typeof input[market.key] === 'string' ? input[market.key]!.trim() : '';
    if (!raw) {
      return {
        ok: false,
        code: 'DATABASE_URL_REQUIRED',
        message: `${market.databaseEnv} is required for the combined public sheet`,
      };
    }
    if (!DATABASE_URL_PATTERN.test(raw)) {
      return {
        ok: false,
        code: 'DATABASE_URL_INVALID',
        message: `${market.databaseEnv} is not a valid PostgreSQL URL`,
      };
    }
    const prior = seen.get(raw);
    if (prior) {
      return {
        ok: false,
        code: 'DUPLICATE_DATABASE_URL',
        message: `${prior.databaseEnv} and ${market.databaseEnv} must name distinct market databases`,
      };
    }
    seen.set(raw, market);
    urls[market.key] = raw;
  }
  return { ok: true, urls };
}

/**
 * Load one projection per market for the combined public sheet in canonical [us-online, ru-moscow]
 * order, independent of selectedMarketKey. Each market uses its own database URL, reviewed config,
 * repeatable-read snapshot, ledger identity and region rule. Offers from one market are composed at
 * a single historical market cut.
 */
export async function loadCombinedMarketProjections(input: {
  databaseUrls: MarketDatabaseUrls;
  selectedMarketKey?: string | null | undefined;
  includeManualOffers?: boolean | undefined;
  rootDir?: string | undefined;
}): Promise<CombinedProjectionOutcome> {
  const selectedMarketKey = resolveMarketKey(input.selectedMarketKey);
  const validated = validateMarketDatabaseUrls(input.databaseUrls);
  if (!validated.ok) {
    return {
      status: 'failed',
      selectedMarketKey,
      code: validated.code,
      message: validated.message,
      markets: [],
    };
  }
  const dbs = new Map<MarketKey, Db>();
  try {
    const marketOutcomes: MarketProjectionOutcome[] = [];
    for (const market of MARKETS) {
      const config = await loadMarketConfig(market.key);
      const db = createDb(validated.urls[market.key], {
        connectionTimeoutMillis: 20000,
        queryTimeoutMillis: 30000,
      });
      dbs.set(market.key, db);
      const outcome = await loadContributorSnapshot(db, config);
      if (outcome.status === 'failed') {
        marketOutcomes.push({ status: 'failed', marketKey: market.key, code: outcome.code });
        continue;
      }
      if (outcome.status === 'no-publication') {
        marketOutcomes.push({ status: 'no-publication', marketKey: market.key });
        continue;
      }
      const snapshots: ContributorSnapshot[] = [outcome];
      if (input.includeManualOffers) {
        const manualRecords = await loadManualOffers(input.rootDir ?? path.resolve('.'), config);
        const manualSnapshot = manualOffersSnapshot(config, manualRecords, snapshots);
        if (manualSnapshot) snapshots.push(manualSnapshot);
      }
      marketOutcomes.push(composeMarketProjection(snapshots, config));
    }
    if (marketOutcomes.some((outcome) => outcome.status === 'failed')) {
      const details = marketOutcomes
        .filter(
          (outcome): outcome is Extract<MarketProjectionOutcome, { status: 'failed' }> =>
            outcome.status === 'failed',
        )
        .map((outcome) => `${outcome.marketKey}: ${outcome.code}`);
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        message: `combined public sheet projection failed (${details.join(', ')})`,
        markets: marketOutcomes,
      };
    }
    if (marketOutcomes.some((outcome) => outcome.status === 'no-publication')) {
      return {
        status: 'not-ready',
        selectedMarketKey,
        markets: marketOutcomes,
      };
    }
    const editions = marketOutcomes.flatMap((outcome) =>
      outcome.status === 'edition' ? [outcome.projection] : [],
    );
    if (editions.length !== 2) {
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        message: 'combined public sheet projection failed (both market editions are required)',
        markets: marketOutcomes,
      };
    }
    return {
      status: 'ready',
      selectedMarketKey,
      markets: [editions[0]!, editions[1]!],
    };
  } finally {
    for (const db of dbs.values()) {
      await closeDb(db);
    }
  }
}

export function combinedProjectionFailureMessage(
  outcome: Extract<CombinedProjectionOutcome, { status: 'failed' }>,
): string {
  return outcome.message;
}
