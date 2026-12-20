import type { Capture } from '../../domain/adapter.js';

export type ValidityResult = 'valid' | 'expired' | 'invalid';

function civilDate(instant: Date, timezone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(instant);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (!year || !month || !day) return null;
    return `${year}-${month}-${day}`;
  } catch {
    return null;
  }
}

function validCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Evaluate an explicit Offer priceValidUntil against capture verification time.
 * Date-only values are civil dates in the reviewed edition timezone (not UTC midnight);
 * timestamp values carry their own supplied offset.
 */
export function evaluatePriceValidUntil(
  raw: unknown,
  capture: Capture,
  timezone: string,
): ValidityResult {
  if (raw === undefined || raw === null) return 'valid';
  if (typeof raw !== 'string') return 'invalid';
  const value = raw.normalize('NFKC').trim();
  if (!value) return 'invalid';
  const captureInstant = new Date(capture.verifiedAt);
  const captureMs = Number.isNaN(captureInstant.getTime())
    ? Date.parse(capture.fetchedAt)
    : captureInstant.getTime();
  if (Number.isNaN(captureMs)) return 'invalid';

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!validCalendarDate(value)) return 'invalid';
    const date = civilDate(new Date(captureMs), timezone);
    if (!date) return 'invalid';
    return date > value ? 'expired' : 'valid';
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const validUntilMs = Date.parse(value);
    if (Number.isNaN(validUntilMs)) return 'invalid';
    return captureMs > validUntilMs ? 'expired' : 'valid';
  }
  return 'invalid';
}
