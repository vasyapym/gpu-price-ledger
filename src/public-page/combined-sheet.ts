import type { MarketDatabaseUrls, MarketKey } from '../markets.js';
import {
  combinedProjectionFailureMessage,
  loadCombinedMarketProjections,
  type CombinedProjectionFailureCode,
} from './combined-projection.js';
import type { MarketProjection } from './market-projection.js';

export type PublicSheetFailureCode =
  | CombinedProjectionFailureCode
  | 'COMBINED_RENDERER_REQUIRED'
  | 'PUBLIC_SHEET_NOT_READY'
  | 'GENERATED_AT_BEFORE_AS_OF'
  | 'RENDER_FAILED';

/** Safe, operator-facing delivery error. Messages never include credentials, connection URLs or internal IDs. */
export class PublicSheetDeliveryError extends Error {
  constructor(
    readonly code: PublicSheetFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'PublicSheetDeliveryError';
  }
}

export interface CombinedSheetFacts {
  readonly selectedMarketKey: MarketKey;
  /** Canonical order: present MARKETS in sheet order, independent of which database was selected with GPU_LEDGER_MARKET. */
  readonly markets: readonly MarketProjection[];
  /** Canonical order: markets with no accepted live publication yet, named on the sheet. */
  readonly missingMarkets?: readonly MarketKey[];
  readonly generatedAt: string;
}

export interface PublicSheetArtifact {
  readonly document: string;
  readonly asOf: string;
  readonly offers: number;
}

/**
 * Creative renderer integration seam. This function receives neutral projection facts only and
 * returns the complete static document plus commit metadata. It must not be implemented here as
 * transitional HTML; the final dual-market renderer plugs into this signature.
 */
export type CombinedPriceSheetRenderer = (
  facts: CombinedSheetFacts,
) => PublicSheetArtifact | Promise<PublicSheetArtifact>;

export interface RenderCombinedSheetInput {
  readonly databaseUrls: MarketDatabaseUrls;
  readonly selectedMarketKey?: string | null | undefined;
  readonly includeManualOffers?: boolean | undefined;
  readonly render: CombinedPriceSheetRenderer | null;
  readonly generatedAt?: string | undefined;
  readonly rootDir?: string | undefined;
}

/**
 * Load both live market projections and hand their neutral facts to the Creative renderer.
 * Missing/invalid counterparts, failed reads and a not-yet-ready market fail closed; there is no
 * single-market fallback. No HTML, CSS or public prose lives in this module.
 */
export async function renderCombinedSheet(input: RenderCombinedSheetInput): Promise<PublicSheetArtifact> {
  if (!input.render) {
    throw new PublicSheetDeliveryError(
      'COMBINED_RENDERER_REQUIRED',
      'The combined public sheet renderer is not connected yet',
    );
  }
  const combined = await loadCombinedMarketProjections({
    databaseUrls: input.databaseUrls,
    selectedMarketKey: input.selectedMarketKey,
    includeManualOffers: input.includeManualOffers,
    rootDir: input.rootDir,
  });
  if (combined.status === 'failed') {
    throw new PublicSheetDeliveryError(combined.code, combinedProjectionFailureMessage(combined));
  }
  const markets = combined.status === 'not-ready'
    ? combined.markets.flatMap((market) => market.status === 'edition' ? [market.projection] : [])
    : combined.markets;
  const missingMarkets = combined.status === 'not-ready'
    ? combined.markets
        .filter((market) => market.status === 'no-publication')
        .map((market) => market.marketKey)
    : [];
  if (markets.length === 0) {
    throw new PublicSheetDeliveryError(
      'PUBLIC_SHEET_NOT_READY',
      `No market has an accepted live publication (missing: ${missingMarkets.join(', ')})`,
    );
  }
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const generatedMs = Date.parse(generatedAt);
  const latestAsOfMs = Math.max(...markets.map((market) => Date.parse(market.asOf)));
  if (!Number.isFinite(generatedMs) || !Number.isFinite(latestAsOfMs) || generatedMs < latestAsOfMs) {
    throw new PublicSheetDeliveryError(
      'GENERATED_AT_BEFORE_AS_OF',
      'The generated clock precedes the latest market edition',
    );
  }
  let artifact: PublicSheetArtifact;
  try {
    artifact = await input.render({
      selectedMarketKey: combined.selectedMarketKey,
      markets,
      ...(missingMarkets.length > 0 ? { missingMarkets } : {}),
      generatedAt,
    });
  } catch (error) {
    if (error instanceof PublicSheetDeliveryError) throw error;
    throw new PublicSheetDeliveryError('RENDER_FAILED', 'The combined public sheet renderer failed');
  }
  if (
    !artifact ||
    typeof artifact.document !== 'string' ||
    typeof artifact.asOf !== 'string' ||
    typeof artifact.offers !== 'number'
  ) {
    throw new PublicSheetDeliveryError('RENDER_FAILED', 'The combined public sheet renderer returned an invalid artifact');
  }
  return artifact;
}
