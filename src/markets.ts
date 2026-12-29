export type MarketKey = 'us-online' | 'ru-moscow' | 'tw-online' | 'kr-online' | 'jp-online';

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
  readonly databaseEnv: string;
  readonly evidenceRootEnv: string;
}

/** Sheet order: United States, Moscow, then the Asian online markets. */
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
    databaseEnv: 'GPU_LEDGER_US_DATABASE_URL',
    evidenceRootEnv: 'GPU_LEDGER_US_EVIDENCE_DIR',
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
    databaseEnv: 'GPU_LEDGER_RU_DATABASE_URL',
    evidenceRootEnv: 'GPU_LEDGER_RU_EVIDENCE_DIR',
  },
  {
    key: 'tw-online',
    country: 'TW',
    region: null,
    displayName: 'Taiwan',
    tz: 'Asia/Taipei',
    currency: 'TWD',
    locale: 'zh-TW',
    channel: 'web',
    requestHeaders: { 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
    databaseEnv: 'GPU_LEDGER_TW_DATABASE_URL',
    evidenceRootEnv: 'GPU_LEDGER_TW_EVIDENCE_DIR',
  },
  {
    key: 'kr-online',
    country: 'KR',
    region: null,
    displayName: 'Korea',
    tz: 'Asia/Seoul',
    currency: 'KRW',
    locale: 'ko-KR',
    channel: 'web',
    requestHeaders: { 'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8' },
    databaseEnv: 'GPU_LEDGER_KR_DATABASE_URL',
    evidenceRootEnv: 'GPU_LEDGER_KR_EVIDENCE_DIR',
  },
  {
    key: 'jp-online',
    country: 'JP',
    region: null,
    displayName: 'Japan',
    tz: 'Asia/Tokyo',
    currency: 'JPY',
    locale: 'ja-JP',
    channel: 'web',
    requestHeaders: { 'Accept-Language': 'ja-JP,ja;q=0.9,en;q=0.8' },
    databaseEnv: 'GPU_LEDGER_JP_DATABASE_URL',
    evidenceRootEnv: 'GPU_LEDGER_JP_EVIDENCE_DIR',
  },
]);

export type MarketDatabaseUrls = Readonly<
  Partial<Record<MarketKey, string | null | undefined>>
>;

/** Single-market DB URL: per-market env wins; falls back to DATABASE_URL (e.g. restore-rehearsal). */
export function marketDatabaseUrl(
  marketKey: MarketKey,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const perMarket = env[marketFor(marketKey).databaseEnv]?.trim();
  if (perMarket) return perMarket;
  const fallback = env.DATABASE_URL?.trim();
  return fallback || undefined;
}

/** All-market DB URLs: strict per-market env only; never falls back to DATABASE_URL. */
export function marketDatabaseUrlsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<MarketKey, string | undefined> {
  const urls = {} as Record<MarketKey, string | undefined>;
  for (const market of MARKETS) urls[market.key] = env[market.databaseEnv]?.trim() || undefined;
  return urls;
}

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
