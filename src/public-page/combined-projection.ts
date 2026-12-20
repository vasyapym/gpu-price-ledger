import { closeDb, createDb } from '../db.js';
import {
  loadReviewedConfig,
  resolveReviewedMarketKey,
  REVIEWED_MARKET_KEYS,
  type ReviewedMarketKey,
} from '../domain/reviewed-config.js';
import {
  loadMarketProjection,
  type MarketProjection,
  type MarketProjectionOutcome,
} from './market-projection.js';

/** Public sheet order: United States first, Moscow second, independent of selector direction. */
export const PUBLIC_SHEET_MARKET_ORDER: readonly ReviewedMarketKey[] = ['us-online', 'ru-moscow'];

export type CombinedProjectionFailureCode =
  | 'DATABASE_URL_REQUIRED'
  | 'DATABASE_URL_INVALID'
  | 'COUNTERPART_DATABASE_URL_REQUIRED'
  | 'COUNTERPART_DATABASE_URL_INVALID'
  | 'MARKET_PROJECTION_FAILED';

export type CombinedProjectionOutcome =
  | {
      readonly status: 'ready';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly markets: readonly [MarketProjection, MarketProjection];
    }
  | {
      readonly status: 'not-ready';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly markets: readonly MarketProjectionOutcome[];
    }
  | {
      readonly status: 'failed';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly code: CombinedProjectionFailureCode;
      readonly markets: readonly MarketProjectionOutcome[];
    };

const DATABASE_URL_PATTERN = /^postgres(?:ql)?:\/\//i;

export function validateDatabaseUrls(
  databaseUrl: string | null | undefined,
  otherDatabaseUrl: string | null | undefined,
): { ok: true; databaseUrl: string; otherDatabaseUrl: string } | { ok: false; code: CombinedProjectionFailureCode; message: string } {
  const primary = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
  if (!primary) {
    return { ok: false, code: 'DATABASE_URL_REQUIRED', message: 'DATABASE_URL is required for the combined public sheet' };
  }
  if (!DATABASE_URL_PATTERN.test(primary)) {
    return { ok: false, code: 'DATABASE_URL_INVALID', message: 'DATABASE_URL is not a valid PostgreSQL URL' };
  }
  const counterpart = typeof otherDatabaseUrl === 'string' ? otherDatabaseUrl.trim() : '';
  if (!counterpart) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_REQUIRED',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL is required for the combined public sheet',
    };
  }
  if (!DATABASE_URL_PATTERN.test(counterpart)) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_INVALID',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL is not a valid PostgreSQL URL',
    };
  }
  if (counterpart === primary) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_INVALID',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL must name the counterpart deployment, not the selected deployment',
    };
  }
  return { ok: true, databaseUrl: primary, otherDatabaseUrl: counterpart };
}

function counterpartMarketKey(selectedMarketKey: ReviewedMarketKey): ReviewedMarketKey {
  const others = REVIEWED_MARKET_KEYS.filter((key) => key !== selectedMarketKey);
  if (others.length !== 1) {
    throw new Error('CONFIG_DRIFT: exactly two reviewed markets are required for a combined projection');
  }
  return others[0]!;
}

/**
 * Load both reviewed live deployments independently. Each market uses its own repeatable-read
 * snapshot and its own reviewed config/profile/digest check. The selector maps DATABASE_URL to
 * the selected market and GPU_LEDGER_OTHER_DATABASE_URL to its counterpart; market ordering in
 * the result is always canonical [us-online, ru-moscow] in either selector direction.
 */
export async function loadCombinedMarketProjections(input: {
  databaseUrl: string | null | undefined;
  marketKey?: string | null | undefined;
  otherDatabaseUrl: string | null | undefined;
  rootDir?: string;
}): Promise<CombinedProjectionOutcome> {
  const selectedMarketKey = resolveReviewedMarketKey(input.marketKey);
  const urls = validateDatabaseUrls(input.databaseUrl, input.otherDatabaseUrl);
  if (!urls.ok) {
    return {
      status: 'failed',
      selectedMarketKey,
      code: urls.code,
      markets: [],
    };
  }
  const otherMarketKey = counterpartMarketKey(selectedMarketKey);
  const [selectedConfig, otherConfig] = await Promise.all([
    loadReviewedConfig({
      marketKey: selectedMarketKey,
      ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
    }),
    loadReviewedConfig({
      marketKey: otherMarketKey,
      ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
    }),
  ]);
  const selectedDb = createDb(urls.databaseUrl, { connectionTimeoutMillis: 20000, queryTimeoutMillis: 30000 });
  const otherDb = createDb(urls.otherDatabaseUrl, { connectionTimeoutMillis: 20000, queryTimeoutMillis: 30000 });
  try {
    const [selectedOutcome, otherOutcome] = await Promise.all([
      loadMarketProjection(selectedDb, selectedConfig),
      loadMarketProjection(otherDb, otherConfig),
    ]);
    const byMarket = new Map<ReviewedMarketKey, MarketProjectionOutcome>([
      [selectedMarketKey, selectedOutcome],
      [otherMarketKey, otherOutcome],
    ]);
    const ordered = PUBLIC_SHEET_MARKET_ORDER.map((key) => {
      const outcome = byMarket.get(key);
      if (!outcome) throw new Error(`missing projection outcome for ${key}`);
      return outcome;
    });
    if (ordered.some((outcome) => outcome.status === 'failed')) {
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        markets: ordered,
      };
    }
    if (ordered.some((outcome) => outcome.status === 'no-publication')) {
      return {
        status: 'not-ready',
        selectedMarketKey,
        markets: ordered,
      };
    }
    const editions = ordered.flatMap((outcome) =>
      outcome.status === 'edition' ? [outcome.projection] : [],
    );
    if (editions.length !== 2) {
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        markets: ordered,
      };
    }
    return {
      status: 'ready',
      selectedMarketKey,
      markets: [editions[0]!, editions[1]!],
    };
  } finally {
    await Promise.all([closeDb(selectedDb), closeDb(otherDb)]);
  }
}

export function combinedProjectionFailureMessage(outcome: Extract<CombinedProjectionOutcome, { status: 'failed' }>): string {
  if (outcome.code === 'DATABASE_URL_REQUIRED') return 'DATABASE_URL is required for the combined public sheet';
  if (outcome.code === 'DATABASE_URL_INVALID') return 'DATABASE_URL is not a valid PostgreSQL URL';
  if (outcome.code === 'COUNTERPART_DATABASE_URL_REQUIRED') {
    return 'GPU_LEDGER_OTHER_DATABASE_URL is required for the combined public sheet';
  }
  if (outcome.code === 'COUNTERPART_DATABASE_URL_INVALID') {
    return 'GPU_LEDGER_OTHER_DATABASE_URL is not a valid counterpart database URL';
  }
  const details = outcome.markets
    .filter((market): market is Extract<MarketProjectionOutcome, { status: 'failed' }> => market.status === 'failed')
    .map((market) => `${market.marketKey}: ${market.code}`);
  return `combined public sheet projection failed${details.length ? ` (${details.join(', ')})` : ''}`;
}
