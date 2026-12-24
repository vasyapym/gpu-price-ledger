import { findSource, originFor } from '../sources/registry.js';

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
  const source = sourceKey === undefined ? undefined : findSource(sourceKey);
  if (source === undefined) return value; // no key or unknown key: generic gate only
  if (source.publicLink === 'origin') {
    return parsed.origin === originFor(source.key) ? value : null;
  }
  return source.items.some((item) => item.url === value) ? value : null;
}

export function safePublicHref(raw: unknown, sourceKey?: string): string | null {
  return validatePublicProductUrl(raw, sourceKey);
}
