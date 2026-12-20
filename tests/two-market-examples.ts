import type { CombinedSheetFacts } from '../src/public-page/combined-sheet.js';
import type {
  BoardIdentity, BoardProjection, BoardSourceCoverage, MarketIdentityFacts, MarketProjection,
  OfferFact, OfferLane, PublicTaxLane,
} from '../src/public-page/market-projection.js';

/** Synthetic prices, stores' fixture keys and reserved example URLs. Never a publication input. */
export const usMarket: MarketIdentityFacts = {
  key: 'us-online', country: 'US', region: null, displayName: 'United States',
  timezone: 'America/New_York', tz: 'America/New_York', currency: 'USD',
};
export const ruMarket: MarketIdentityFacts = {
  key: 'ru-moscow', country: 'RU', region: 'Москва', displayName: 'Москва',
  timezone: 'Europe/Moscow', tz: 'Europe/Moscow', currency: 'RUB',
};

export function exampleBoard(
  slug: string, brand: string, variant: string, displayMpn: string,
  model = 'GeForce RTX 5060', vramMiB = 8192, configSlug = 'rtx-5060-8gb-gddr7-desktop',
): BoardIdentity {
  return {
    slug, configSlug, brand, variant, revision: '1', displayMpn,
    config: { slug: configSlug, familySlug: 'test-family', vendor: 'Test', model, vramMiB, memoryType: 'GDDR7', form: 'desktop' },
  };
}

export const msi = exampleBoard('example-msi', 'MSI', 'VENTUS 2X OC BLACK PLUS', 'G506T-16V2CBP', 'GeForce RTX 5060 Ti', 16384, 'rtx-5060-ti-16gb-gddr7-desktop');
export const pny = exampleBoard('example-pny', 'PNY', 'OC Dual Fan', 'VCG50608DFXPB1-O');
export const asus = exampleBoard('example-asus', 'ASUS', 'PRIME OC Edition', 'PRIME-RTX5060-O8G');
export const palit: BoardIdentity = {
  ...exampleBoard('palit-rtx3060-infinity-2-oc-12gb', 'Palit', 'Infinity 2 OC', 'TEST-PALIT-12GB'),
  configSlug: 'rtx-3060-12gb-gddr6-desktop',
  config: { ...pny.config, slug: 'rtx-3060-12gb-gddr6-desktop', model: 'GeForce RTX 3060', vramMiB: 12288, memoryType: 'GDDR6' },
};
const dual = exampleBoard('asus-dual-rtx5060ti-o16g', 'ASUS', 'Dual OC', 'TEST-DUAL-16GB', 'GeForce RTX 5060 Ti', 16384, 'rtx-5060-ti-16gb-gddr7-desktop');
const gigabyte = exampleBoard('gigabyte-rtx5070ti-gaming-oc-16gb', 'Gigabyte', 'Gaming OC', 'TEST-GAMING-16GB', 'GeForce RTX 5070 Ti', 16384, 'rtx-5070-ti-16gb-gddr7-desktop');

export function source(key: string, name: string, eligible = true): BoardSourceCoverage {
  return { sourceKey: key, storeName: name, sellerKey: key, state: eligible ? 'eligible' : 'tracked-without-eligible-offer' };
}
export const beach = source('fixture-beach', 'Beach Audio');
export const hssl = source('fixture-hssl', 'HSSL Technologies');
export const staples = source('fixture-staples', 'Staples');
export const eshop = source('fixture-asus', 'ASUS eShop USA');
export const regard = source('regard', 'Regard');
export const citilink = source('citilink', 'Citilink', false);

export function exampleOffer(
  board: BoardIdentity, position: BoardSourceCoverage, minor: string, tax: PublicTaxLane = 'unknown',
): OfferFact {
  const russian = position.sourceKey === 'regard' || position.sourceKey === 'citilink';
  const host = russian ? `www.${position.sourceKey}.ru` : `${position.sourceKey}.example`;
  return {
    store: { key: position.sourceKey, name: position.storeName },
    seller: { key: position.sellerKey, name: position.storeName },
    board: { slug: board.slug, configSlug: board.configSlug, displayMpn: board.displayMpn },
    url: `https://${host}/product/${board.slug}`,
    price: { minor, currency: russian ? 'RUB' : 'USD', tax },
    shipping: null, condition: 'new', terms: 'regular',
    verifiedAt: russian ? '2026-12-19T11:10:00.000Z' : '2026-12-20T15:25:00.000Z',
    freshUntil: russian ? '2026-12-20T23:10:00.000Z' : '2026-12-22T03:25:00.000Z',
  };
}

export function exampleLane(first: OfferFact, ...rest: OfferFact[]): OfferLane {
  const offers = [first, ...rest];
  const sellers = [...new Map(offers.map((offer) => [offer.seller.key, offer.seller] as const)).values()];
  return { currency: first.price.currency, tax: first.price.tax, condition: 'new', terms: 'regular', offers, sellers, comparable: sellers.length > 1 };
}

export function exampleRow(board: BoardIdentity, sources: readonly BoardSourceCoverage[], lanes: readonly OfferLane[]): BoardProjection {
  return { board, sources, lanes, classification: lanes.some((lane) => lane.comparable) ? 'comparison' : lanes.length ? 'priced' : 'empty' };
}

export function exampleMarket(market: MarketIdentityFacts, boards: readonly BoardProjection[], asOf: string): MarketProjection {
  const offerCount = boards.reduce((total, board) => total + board.lanes.reduce((n, lane) => n + lane.offers.length, 0), 0);
  return { kind: 'historical', market, asOf, boards, offerCount };
}

export const usAsOf = '2026-12-20T17:45:00.000Z';
export const ruAsOf = '2026-12-19T16:00:00.000Z';
export const usExamples = exampleMarket(usMarket, [
  exampleRow(msi, [beach, hssl], [exampleLane(exampleOffer(msi, beach, '64807', 'excluded'), exampleOffer(msi, hssl, '67990', 'excluded'))]),
  exampleRow(pny, [staples], [exampleLane(exampleOffer(pny, staples, '36709'))]),
  exampleRow(asus, [eshop], [exampleLane(exampleOffer(asus, eshop, '39900'))]),
], usAsOf);
export const ruExamples = exampleMarket(ruMarket, [palit, dual, gigabyte].map((board, index) =>
  exampleRow(board, [citilink, regard], [exampleLane(exampleOffer(board, regard, ['4180000', '8950000', '14760000'][index] ?? '10000'))]),
), ruAsOf);

export function exampleFacts(us = usExamples, ru = ruExamples): CombinedSheetFacts {
  return { selectedMarketKey: 'us-online', markets: [us, ru], generatedAt: '2026-12-20T18:00:00.000Z' };
}
