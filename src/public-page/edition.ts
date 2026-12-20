import type { BoardScope, Store, market } from './catalog.js';

/** The manual notice is deliberately incapable of carrying offers or a build clock. */
export const manualEdition = {
  kind: 'manual',
  asOf: '2026-12-19T21:43:00.000Z',
} as const;

type Money = { readonly minor: string; readonly currency: string };
type Tax = 'included' | 'excluded' | 'unknown';

/** Presentation subset only. The trusted caller owns provenance, routes,
 * eligibility, coherent clocks, grouping and order (ADR 0010). */
export interface PublishedOffer {
  readonly store: { readonly key: Store['key'] };
  readonly seller: { readonly key: string; readonly name: string };
  readonly config: { readonly slug: BoardScope['configSlug'] };
  readonly board: { readonly slug: BoardScope['boardSlug'] };
  readonly match: 'board';
  readonly marketKey: typeof market.key;
  readonly url: string;
  readonly price: Money & { readonly tax: Tax };
  readonly shipping: Money | null;
  readonly verifiedAt: string;
}

export interface PublishedGroup {
  readonly currency: string;
  readonly tax: Tax;
  readonly condition: 'new';
  readonly terms: 'regular';
  readonly offers: readonly PublishedOffer[];
}

export interface BoardSection {
  readonly scope: BoardScope & { readonly comparisonLevel: 'board' };
  readonly groups: readonly PublishedGroup[];
}

export interface HistoricalEdition {
  readonly kind: 'historical';
  readonly marketKey: typeof market.key;
  readonly asOf: string;
  readonly generatedAt: string;
  readonly sections: readonly BoardSection[];
}

export type Edition = typeof manualEdition | HistoricalEdition;
