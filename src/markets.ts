export type MarketKey = 'us-online' | 'ru-moscow';

export interface Market {
  readonly key: MarketKey;
  readonly country: string;
  readonly region: string | null;
  readonly displayName: string;
  readonly tz: string;
  readonly currency: string;
  readonly locale: string;
  readonly channel: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
}

/** Sheet order: us-online first. */
export const MARKETS: readonly Market[] = Object.freeze([
  {
    key: 'us-online',
    country: 'US',
    region: null,
    displayName: 'United States',
    tz: 'America/New_York',
    currency: 'USD',
    locale: 'en-US',
    channel: 'web',
    requestHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  },
  {
    key: 'ru-moscow',
    country: 'RU',
    region: 'Москва',
    displayName: 'Москва',
    tz: 'Europe/Moscow',
    currency: 'RUB',
    locale: 'ru-RU',
    channel: 'web',
    requestHeaders: {},
  },
]);

export const MARKET_KEYS: readonly MarketKey[] = MARKETS.map((market) => market.key);

export function isMarketKey(value: string): value is MarketKey {
  return (MARKET_KEYS as readonly string[]).includes(value);
}

export function findMarket(key: string): Market | undefined {
  return MARKETS.find((market) => market.key === key);
}

export function marketCurrency(marketKey: string): string | null {
  return findMarket(marketKey)?.currency ?? null;
}

export function liveLanguageHeader(market: Pick<Market, 'locale'>): string {
  return `${market.locale},${market.locale.split('-')[0]};q=0.9`;
}

export function marketFor(key: string): Market {
  const found = findMarket(key);
  if (!found) throw new Error(`UNKNOWN_MARKET: ${key}`);
  return found;
}
