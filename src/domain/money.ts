const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = {
  RUB: 2,
  USD: 2,
  EUR: 2,
  KZT: 2,
  TWD: 2,
  KRW: 0,
  JPY: 0,
};

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  RUB: '₽',
  USD: '$',
  EUR: '€',
  KZT: '₸',
  TWD: 'NT$',
  KRW: '₩',
  JPY: '¥',
};

export function currencyExponent(currency: string): number {
  const exponent = CURRENCY_EXPONENTS[currency];
  if (exponent === undefined) throw new Error(`unsupported currency: ${currency}`);
  return exponent;
}

/** Exact decimal string -> minor units as a non-negative integer string. No floating point. */
export function minorUnits(decimal: string, exponent: number): string {
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 4) throw new Error('currency exponent');
  if (decimal.length > 24) throw new Error('amount too long');
  const match = /^(0|[1-9][0-9]*)(?:[.]([0-9]+))?$/.exec(decimal);
  if (!match) throw new Error('invalid amount');
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) throw new Error('too many decimal places');
  const integer = match[1] ?? '';
  const digits = integer + fraction.padEnd(exponent, '0');
  const value = BigInt(digits);
  if (value > 9223372036854775807n) throw new Error('amount overflow');
  return value.toString();
}

export function parseMoney(
  amount: string,
  currency: string,
  options: { allowZero?: boolean } = {},
): { minor: string; currency: string } {
  const minor = minorUnits(amount, currencyExponent(currency));
  if (!options.allowZero && BigInt(minor) === 0n) throw new Error('amount must be positive');
  return { minor, currency };
}

export function formatMoney(minor: string, currency: string): string {
  const exponent = currencyExponent(currency);
  const value = BigInt(minor);
  if (value < 0n) throw new Error('negative amount');
  const scale = 10n ** BigInt(exponent);
  const whole = value / scale;
  const fraction = value % scale;
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency;
  if (fraction === 0n) return `${grouped} ${symbol}`;
  return `${grouped},${fraction.toString().padStart(exponent, '0')} ${symbol}`;
}
