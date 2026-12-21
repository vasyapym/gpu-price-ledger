import type { CombinedPriceSheetRenderer } from './combined-sheet.js';
import { renderCombinedPriceSheet } from './two-market-sheet.js';

export type PublicSheetMode =
  | { readonly kind: 'legacy-single' }
  | { readonly kind: 'combined'; readonly render: CombinedPriceSheetRenderer; readonly includeManualOffers?: boolean };

/** Both publication-triggered sync and page:sync require the paired live editions. */
export function productionPublicSheetMode(): PublicSheetMode {
  return { kind: 'combined', render: renderCombinedPriceSheet, includeManualOffers: true };
}
