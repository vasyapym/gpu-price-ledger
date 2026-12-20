import type { Issue } from '../../domain/adapter.js';
import type { InertDocument } from '../html-document.js';

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nonBlank(value: unknown, max = 1024): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').trim();
  if (!normalized || normalized.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(normalized)) {
    return null;
  }
  return normalized;
}

export function isProductType(value: unknown): boolean {
  if (value === 'Product') return true;
  if (Array.isArray(value)) return value.some((entry) => entry === 'Product');
  return false;
}

export function isOfferType(value: unknown): boolean {
  if (value === 'Offer') return true;
  if (Array.isArray(value)) return value.some((entry) => entry === 'Offer');
  return false;
}

/** Parse inert application/ld+json scripts. Any malformed or external authoritative script fails closed. */
export function parseJsonLdScripts(inert: InertDocument, issues: Issue[]): unknown[] {
  const scripts = inert.scripts.filter((script) => {
    const essence = (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
    return essence === 'application/ld+json';
  });
  const roots: unknown[] = [];
  for (const script of scripts) {
    if (script.hasSrc || !script.hasStartTag || !script.hasEndTag) {
      issues.push({
        code: 'STRUCTURE_UNRECOGNIZED',
        severity: 'scope',
        locator: 'script[type="application/ld+json"]',
        detail: 'authoritative JSON-LD script is external or incomplete',
      });
      continue;
    }
    if (script.text.trim().length === 0) continue;
    if (script.text.length > 2_000_000) {
      issues.push({
        code: 'STRUCTURE_UNRECOGNIZED',
        severity: 'scope',
        locator: 'script[type="application/ld+json"]',
        detail: 'authoritative JSON-LD script exceeds bounded size',
      });
      continue;
    }
    try {
      roots.push(JSON.parse(script.text) as unknown);
    } catch {
      issues.push({
        code: 'JSONLD_PARSE_ERROR',
        severity: 'scope',
        locator: 'script[type="application/ld+json"]',
        detail: 'authoritative JSON-LD script is not valid JSON',
      });
    }
  }
  return roots;
}

export function collectJsonLdProducts(roots: unknown[]): JsonRecord[] {
  const products: JsonRecord[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    if (isProductType(value['@type'])) products.push(value);
    if (Object.hasOwn(value, '@graph')) visit(value['@graph'], depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return products;
}

/** Flatten Offer object(s) from a Product.offers value without choosing a first or lowest amount. */
export function flattenOffers(raw: unknown): { offers: JsonRecord[]; unsupported: boolean } {
  const offers: JsonRecord[] = [];
  let unsupported = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!isRecord(value)) return;
    if (Object.hasOwn(value, '@offers')) {
      visit(value['@offers']);
      return;
    }
    if (Object.hasOwn(value, '@type') && !isOfferType(value['@type'])) {
      unsupported = true;
      return;
    }
    offers.push(value);
  };
  visit(raw);
  return { offers, unsupported };
}

export function schemaTerm(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.normalize('NFKC').trim();
  if (!trimmed) return null;
  const prefix = /^https?:\/\/schema\.org\/(.+?)\/?$/i.exec(trimmed);
  return (prefix?.[1] ?? trimmed).toLowerCase();
}

export type UsAvailability = 'in_stock' | 'out' | 'preorder' | 'unknown';
export type UsCondition = 'new' | 'used' | 'refurbished' | 'unknown';

export function mapUsAvailability(
  value: unknown,
  options: { allowLimitedAvailability?: boolean } = {},
): UsAvailability | null {
  const term = schemaTerm(value);
  if (term === null) return null;
  if (term === 'instock') return 'in_stock';
  if (term === 'outofstock' || term === 'soldout') return 'out';
  if (term === 'preorder' || term === 'pre-order') return 'preorder';
  if (options.allowLimitedAvailability && term === 'limitedavailability') return 'in_stock';
  return null;
}

export function mapUsCondition(value: unknown): UsCondition | null {
  const term = schemaTerm(value);
  if (term === null) return null;
  if (term === 'newcondition' || term === 'new') return 'new';
  if (term === 'usedcondition' || term === 'used') return 'used';
  if (term === 'refurbishedcondition' || term === 'refurbished') return 'refurbished';
  return 'unknown';
}

export function rawSchemaValue(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFKC').trim() : '';
}
