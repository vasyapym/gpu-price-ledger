import type { Issue } from '../../domain/adapter.js';
import type { InertDocument } from '../html-document.js';
import { isRecord, nonBlank, type JsonRecord } from './structured.js';
import { parseStructuredUsd, parseUsdDisplay, type UsdAmount } from './money.js';

export interface BcDataAssignment {
  raw: JsonRecord;
  attributes: JsonRecord;
}

/**
 * Parse only the identified inline BigCommerce `var BCData = {...};` JSON assignment.
 * No general JavaScript evaluation and no fallback to scraping script bodies.
 */
export function readBcDataAssignments(inert: InertDocument, issues: Issue[]): BcDataAssignment[] {
  const assignments: BcDataAssignment[] = [];
  for (const script of inert.scripts) {
    const text = script.text.trim();
    if (!/\bBCData\s*=/.test(text)) continue;
    const match = /^(?:(?:var|let|const|window\.)\s*)?BCData\s*=\s*(\{[\s\S]*\})\s*;?$/.exec(text);
    if (!match?.[1]) {
      if (/^\s*(?:(?:var|let|const|window\.)\s*)?BCData\s*=/.test(text)) {
        issues.push({
          code: 'STRUCTURE_UNRECOGNIZED',
          severity: 'scope',
          locator: 'script:BCData',
          detail: 'inline BCData is not a bounded JSON object assignment',
        });
      }
      continue;
    }
    if (match[1].length > 200_000) {
      issues.push({
        code: 'STRUCTURE_UNRECOGNIZED',
        severity: 'scope',
        locator: 'script:BCData',
        detail: 'inline BCData exceeds bounded size',
      });
      continue;
    }
    try {
      const parsed = JSON.parse(match[1]) as unknown;
      if (!isRecord(parsed) || !isRecord(parsed['product_attributes'])) {
        issues.push({
          code: 'STRUCTURE_UNRECOGNIZED',
          severity: 'scope',
          locator: 'BCData.product_attributes',
          detail: 'BCData is not a bounded JSON assignment with product_attributes',
        });
        continue;
      }
      assignments.push({ raw: parsed, attributes: parsed['product_attributes'] });
    } catch {
      issues.push({
        code: 'STRUCTURE_UNRECOGNIZED',
        severity: 'scope',
        locator: 'script:BCData',
        detail: 'inline BCData JSON is invalid',
      });
    }
  }
  return assignments;
}

export interface BcWithoutTaxPrice {
  value: UsdAmount;
  formatted: UsdAmount;
  currency: 'USD';
}

function parseBcPriceAmounts(raw: unknown): { value: UsdAmount | null; formatted: UsdAmount | null; currency: string | null } {
  if (!isRecord(raw)) return { value: null, formatted: null, currency: null };
  const value = parseStructuredUsd(raw['value']);
  const formatted =
    typeof raw['formatted'] === 'string' ? parseUsdDisplay(raw['formatted']) : null;
  const currency = typeof raw['currency'] === 'string' ? raw['currency'].trim() : null;
  return { value, formatted, currency };
}

export function parseBcWithoutTaxPrice(
  price: unknown,
): { ok: true; price: BcWithoutTaxPrice } | { ok: false; code: string; detail: string; locator: string } {
  const locator = 'BCData.product_attributes.price';
  if (!isRecord(price)) {
    return { ok: false, code: 'PRICE_MISSING', detail: 'BCData product price is missing', locator };
  }
  const withoutTax = price['without_tax'];
  if (!isRecord(withoutTax)) {
    return {
      ok: false,
      code: 'PRICE_SEMANTICS_CHANGED',
      detail: 'BigCommerce price.without_tax current block is missing',
      locator: `${locator}.without_tax`,
    };
  }
  const parsed = parseBcPriceAmounts(withoutTax);
  if (parsed.currency !== 'USD') {
    return {
      ok: false,
      code: 'PRICE_SEMANTICS_CHANGED',
      detail: 'BigCommerce price.without_tax explicit USD currency required',
      locator: `${locator}.without_tax.currency`,
    };
  }
  if (!parsed.value || !parsed.formatted) {
    return {
      ok: false,
      code: 'PRICE_INVALID',
      detail: 'BigCommerce price.without_tax value or formatted amount is missing or malformed',
      locator: `${locator}.without_tax`,
    };
  }
  if (parsed.value.minor !== parsed.formatted.minor) {
    return {
      ok: false,
      code: 'PRICE_CONFLICT',
      detail: 'BigCommerce price.without_tax value and formatted amount disagree',
      locator: `${locator}.without_tax`,
    };
  }
  if (Object.hasOwn(price, 'with_tax') && price['with_tax'] !== null && price['with_tax'] !== undefined) {
    const withTaxRaw = price['with_tax'];
    if (!isRecord(withTaxRaw)) {
      return {
        ok: false,
        code: 'TAX_SEMANTICS_UNRESOLVED',
        detail: 'BigCommerce price.with_tax is malformed alongside without_tax',
        locator: `${locator}.with_tax`,
      };
    }
    const withTax = parseBcPriceAmounts(withTaxRaw);
    if (withTax.currency !== null && withTax.currency !== 'USD') {
      return {
        ok: false,
        code: 'PRICE_SEMANTICS_CHANGED',
        detail: 'BigCommerce price.with_tax currency is not USD',
        locator: `${locator}.with_tax.currency`,
      };
    }
    if (!withTax.value && withTaxRaw['value'] !== undefined && withTaxRaw['value'] !== null) {
      return {
        ok: false,
        code: 'PRICE_INVALID',
        detail: 'BigCommerce price.with_tax value is malformed',
        locator: `${locator}.with_tax.value`,
      };
    }
    if (!withTax.formatted && typeof withTaxRaw['formatted'] === 'string' && withTaxRaw['formatted'].trim() !== '') {
      return {
        ok: false,
        code: 'PRICE_INVALID',
        detail: 'BigCommerce price.with_tax formatted amount is malformed',
        locator: `${locator}.with_tax.formatted`,
      };
    }
    if (withTax.value && withTax.value.minor !== parsed.value.minor) {
      return {
        ok: false,
        code: 'TAX_SEMANTICS_UNRESOLVED',
        detail: 'BigCommerce price.with_tax differs from without_tax and the current unit amount is unresolved',
        locator: `${locator}.with_tax`,
      };
    }
    if (withTax.formatted && withTax.formatted.minor !== parsed.value.minor) {
      return {
        ok: false,
        code: 'TAX_SEMANTICS_UNRESOLVED',
        detail: 'BigCommerce price.with_tax formatted amount differs from without_tax and the current unit amount is unresolved',
        locator: `${locator}.with_tax.formatted`,
      };
    }
  }
  const taxLabel = price['tax_label'];
  if (typeof taxLabel === 'string' && /includ/i.test(taxLabel)) {
    return {
      ok: false,
      code: 'TAX_SEMANTICS_UNRESOLVED',
      detail: 'BigCommerce tax label contradicts tax-excluded amount semantics',
      locator: `${locator}.tax_label`,
    };
  }
  return { ok: true, price: { value: parsed.value, formatted: parsed.formatted, currency: 'USD' } };
}

export type BcStockCount =
  | { kind: 'absent' }
  | { kind: 'null' }
  | { kind: 'integer'; value: number; text: string }
  | { kind: 'invalid' };

export function parseBcStockCount(value: unknown): BcStockCount {
  if (value === undefined) return { kind: 'absent' };
  if (value === null) return { kind: 'null' };
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return { kind: 'integer', value, text: String(value) };
    return { kind: 'invalid' };
  }
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value.trim()) && value.trim().length <= 24) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return { kind: 'integer', value: parsed, text: String(parsed) };
  }
  return { kind: 'invalid' };
}

export function bcMessagePresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string') return true;
  return value.trim().length > 0;
}

export function bcFieldString(value: unknown): string | null {
  return nonBlank(value, 128);
}
