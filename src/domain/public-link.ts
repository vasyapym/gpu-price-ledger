import { isReviewedKnsProductUrl } from './kns-routes.js';
import { isReviewedUsProductUrl, isUsSourceKey } from './us-routes.js';

/** Validate a stored public product link without inventing a fallback link. */
export function validatePublicProductUrl(raw: unknown, sourceKey?: string): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > 2048) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  const value = raw;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port) return null;
  if (parsed.hash) return null;
  if (sourceKey === 'regard' && parsed.origin !== 'https://www.regard.ru') return null;
  if (sourceKey === 'citilink' && parsed.origin !== 'https://www.citilink.ru') return null;
  if (sourceKey === 'kns') {
    if (parsed.origin !== 'https://www.kns.ru') return null;
    if (!isReviewedKnsProductUrl(value)) return null;
  }
  if (sourceKey !== undefined && isUsSourceKey(sourceKey)) {
    if (parsed.search) return null;
    if (!isReviewedUsProductUrl(sourceKey, value)) return null;
  }
  return value;
}

export function safePublicHref(raw: unknown, sourceKey?: string): string | null {
  return validatePublicProductUrl(raw, sourceKey);
}
