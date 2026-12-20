import { minorUnits } from '../../domain/money.js';

export interface UsdAmount {
  /** Exact minor units (USD cents) as a decimal integer string. */
  minor: string;
  /** Canonical exact decimal string with two fractional digits. */
  decimal: string;
}

export function formatMinorUsd(minor: string): string {
  if (!/^(?:0|[1-9]\d*)$/.test(minor)) throw new Error('invalid minor units');
  const value = BigInt(minor);
  const whole = value / 100n;
  const fraction = value % 100n;
  return `${whole.toString()}.${fraction.toString().padStart(2, '0')}`;
}

function fromDecimalString(raw: string): UsdAmount | null {
  if (raw.length === 0 || raw.length > 24) return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(raw)) return null;
  try {
    const minor = minorUnits(raw, 2);
    if (BigInt(minor) <= 0n) return null;
    return { minor, decimal: formatMinorUsd(minor) };
  } catch {
    return null;
  }
}

/** Structured amount: JSON number or exact decimal string. No binary multiply/round conversion. */
export function parseStructuredUsd(value: unknown): UsdAmount | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const raw = String(value);
    if (/e/i.test(raw)) return null;
    return fromDecimalString(raw);
  }
  if (typeof value === 'string') {
    const raw = value.normalize('NFKC').trim();
    return fromDecimalString(raw);
  }
  return null;
}

/** Visible US dollar display text, e.g. `$539.99`, `$539`, `$1,039.50`. */
export function parseUsdDisplay(value: string): UsdAmount | null {
  if (value.length > 64) return null;
  const normalized = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const match = /^\$\s?((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d{1,2})?)$/.exec(normalized);
  if (!match?.[1]) return null;
  return fromDecimalString(match[1].replace(/,/g, ''));
}

export function sameUsdAmount(left: UsdAmount | null, right: UsdAmount | null): boolean {
  return left !== null && right !== null && left.minor === right.minor;
}
