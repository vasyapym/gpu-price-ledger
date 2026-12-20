import { closeDb, createDb } from '../db.js';
import { loadReviewedConfig } from '../domain/reviewed-config.js';
import { boards, market, type Store } from './catalog.js';
import type {
  BoardSection,
  HistoricalEdition,
  PublishedGroup,
  PublishedOffer,
} from './edition.js';
import { loadMarketProjection } from './market-projection.js';
import { renderPriceSheet } from './render.js';

export interface LivePublicSheet {
  document: string;
  asOf: string;
  offers: number;
}

/**
 * Legacy RF-only production renderer kept callable until the Creative relay connects the
 * combined two-market renderer. It consumes the same reviewed projection boundary as the
 * combined path but keeps the existing Moscow document/order unchanged.
 */
export async function renderLivePublicSheet(
  databaseUrl: string,
  options: { marketKey?: string } = {},
): Promise<LivePublicSheet> {
  const config = await loadReviewedConfig({ marketKey: options.marketKey ?? 'ru-moscow' });
  if (config.market.key !== market.key) {
    throw new Error(`PUBLIC_SHEET_MARKET_UNSUPPORTED: ${config.market.key} is not supported by this sheet renderer`);
  }
  const db = createDb(databaseUrl, { connectionTimeoutMillis: 20000, queryTimeoutMillis: 30000 });
  let outcome;
  try {
    outcome = await loadMarketProjection(db, config);
  } finally {
    await closeDb(db);
  }
  if (outcome.status === 'failed') {
    if (outcome.code === 'LEDGER_PROFILE_MISMATCH') {
      throw new Error('page:public requires the reviewed live ledger');
    }
    throw new Error(`page:public projection failed: ${outcome.code}`);
  }
  if (outcome.status === 'no-publication') {
    throw new Error('no active accepted live publication to export');
  }
  const projection = outcome.projection;
  const sections: BoardSection[] = [];
  for (const catalogBoard of boards) {
    const projected = projection.boards.find(
      (board) =>
        board.board.slug === catalogBoard.boardSlug &&
        board.board.configSlug === catalogBoard.configSlug,
    );
    if (!projected || projected.lanes.length === 0) continue;
    const groups: PublishedGroup[] = projected.lanes.map((lane) => ({
      currency: lane.currency,
      tax: lane.tax,
      condition: 'new',
      terms: 'regular',
      offers: lane.offers.map((offer): PublishedOffer => ({
        store: { key: offer.store.key as Store['key'] },
        seller: { key: offer.seller.key, name: offer.seller.name },
        config: { slug: offer.board.configSlug as PublishedOffer['config']['slug'] },
        board: { slug: offer.board.slug as PublishedOffer['board']['slug'] },
        match: 'board',
        marketKey: market.key,
        url: offer.url,
        price: {
          minor: offer.price.minor,
          currency: offer.price.currency,
          tax: offer.price.tax,
        },
        shipping:
          offer.shipping === null
            ? null
            : { minor: offer.shipping.minor, currency: offer.shipping.currency },
        verifiedAt: offer.verifiedAt,
      })),
    }));
    sections.push({
      scope: {
        comparisonLevel: 'board',
        configSlug: catalogBoard.configSlug,
        boardSlug: catalogBoard.boardSlug,
      },
      groups,
    });
  }

  const generatedAt = new Date().toISOString();
  const asOfMs = Date.parse(projection.asOf);
  if (Date.parse(generatedAt) < asOfMs) throw new Error('generatedAt precedes asOf');
  const edition: HistoricalEdition = {
    kind: 'historical',
    marketKey: market.key,
    asOf: projection.asOf,
    generatedAt,
    sections,
  };
  return {
    document: renderPriceSheet(edition),
    asOf: projection.asOf,
    offers: projection.offerCount,
  };
}
