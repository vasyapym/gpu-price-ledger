import { currencyExponent, minorUnits } from '../../domain/money.js';

export interface MoneyAmount {
  /** Minor units as a decimal integer string (TWD cents, whole JPY/KRW). */
  minor: string;
  /** Canonical decimal string for the domain: exponent digits after the point. */
  decimal: string;
}

export function canonicalAmount(minor: string, currency: string): MoneyAmount {
  const exponent = currencyExponent(currency);
  const value = BigInt(minor);
  if (value < 0n) throw new Error('negative amount');
  const scale = 10n ** BigInt(exponent);
  const whole = (value / scale).toString();
  const fraction = (value % scale).toString().padStart(exponent, '0');
  return { minor: value.toString(), decimal: exponent === 0 ? whole : `${whole}.${fraction}` };
}

/** Structured amount (JSON-LD price or data attribute): JSON number or exact decimal string. */
export function parseStructuredAmount(value: unknown, currency: string): MoneyAmount | null {
  let raw: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    raw = String(value);
    if (/e/i.test(raw)) return null;
  } else if (typeof value === 'string') {
    raw = value.normalize('NFKC').trim();
  } else {
    return null;
  }
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(raw)) return null;
  try {
    const minor = minorUnits(raw, currencyExponent(currency));
    if (BigInt(minor) <= 0n) return null;
    return canonicalAmount(minor, currency);
  } catch {
    return null;
  }
}

/** Visible display text such as `NT$25,590`, `172,800円`, `₩1,249,000`, `¥57,800(税込)`. */
export function parseDisplayAmount(value: string, currency: string): MoneyAmount | null {
  if (value.length > 96) return null;
  let text = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  text = text.replace(/\((?:税込|税別|税抜|含税|未税)\)/g, '').trim();
  text = text.replace(/^(?:特價|售價|網路售價|優惠特價|価格|販売価格)\s*:?\s*/u, '').trim();
  const patterns: Record<string, RegExp[]> = {
    TWD: [/^(?:NT\$|\$)\s?((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d{1,2})?)$/, /^((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d{1,2})?)\s?元$/],
    JPY: [/^(?:¥|￥)\s?((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*))$/, /^((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*))\s?円$/],
    KRW: [/^(?:₩|원)\s?((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*))$/, /^((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*))\s?원$/],
  };
  const currencyPatterns = patterns[currency];
  if (!currencyPatterns) return null;
  const digits: string | null = (() => {
    for (const pattern of currencyPatterns) {
      const match = pattern.exec(text);
      if (match?.[1]) return match[1].replace(/,/g, '');
    }
    return null;
  })();
  if (!digits) return null;
  try {
    const minor = minorUnits(digits, currencyExponent(currency));
    if (BigInt(minor) <= 0n) return null;
    return canonicalAmount(minor, currency);
  } catch {
    return null;
  }
}
