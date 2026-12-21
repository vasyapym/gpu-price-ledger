import { DailyError } from './errors.js';

/** Reviewed canonical origin identity per live source key (not display name or headline). */
const REVIEWED_ORIGINS: Readonly<Record<string, string>> = {
  regard: 'https://www.regard.ru',
  citilink: 'https://www.citilink.ru',
  beachaudio: 'https://www.beachaudio.com',
  hssl: 'https://hssl.us',
  staples: 'https://www.staples.com',
  'asus-eshop-us': 'https://eshop.asus.com',
  kns: 'https://www.kns.ru',
};

export function reviewedOriginForSourceKey(sourceKey: string): string | null {
  return Object.hasOwn(REVIEWED_ORIGINS, sourceKey) ? (REVIEWED_ORIGINS[sourceKey] ?? null) : null;
}

export function reviewedOriginForSource(sourceKey: string): string {
  const origin = reviewedOriginForSourceKey(sourceKey);
  if (origin === null) throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${sourceKey}`);
  return origin;
}
