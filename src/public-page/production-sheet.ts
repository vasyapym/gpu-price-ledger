import type { CombinedPriceSheetRenderer } from './combined-sheet.js';
import { renderCombinedPriceSheet } from './two-market-sheet.js';

export interface PublicSheetMode {
  readonly render: CombinedPriceSheetRenderer;
  readonly includeManualOffers?: boolean;
}

/** Both publication-triggered sync and page:sync require the paired live editions. */
export function productionPublicSheetMode(): PublicSheetMode {
  return { render: renderCombinedPriceSheet, includeManualOffers: true };
}
