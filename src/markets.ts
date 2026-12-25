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

/** Array order is sheet order: us-online first, as PUBLIC_CONTRIBUTING_DEPLOYMENTS is today. */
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

export function liveLanguageHeader(market: Pick<Market, 'locale'>): string {
  return `${market.locale},${market.locale.split('-')[0]};q=0.9`;
}

export function marketFor(key: string): Market {
  const found = MARKETS.find((market) => market.key === key);
  if (!found) throw new Error(`UNKNOWN_MARKET: ${key}`);
  return found;
}
