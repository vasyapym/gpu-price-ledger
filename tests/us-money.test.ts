import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMinorUsd,
  parseStructuredUsd,
  parseUsdDisplay,
  sameUsdAmount,
} from '../src/sources/us/money.ts';
import { evaluatePriceValidUntil } from '../src/sources/us/validity.ts';
import type { Capture } from '../src/domain/adapter.ts';

test('US money accepts integer, one-decimal, two-decimal and grouped USD amounts exactly', () => {
  assert.deepEqual(parseStructuredUsd(539), { minor: '53900', decimal: '539.00' });
  assert.deepEqual(parseStructuredUsd('539'), { minor: '53900', decimal: '539.00' });
  assert.deepEqual(parseStructuredUsd(539.5), { minor: '53950', decimal: '539.50' });
  assert.deepEqual(parseStructuredUsd('539.5'), { minor: '53950', decimal: '539.50' });
  assert.deepEqual(parseStructuredUsd(539.99), { minor: '53999', decimal: '539.99' });
  assert.deepEqual(parseStructuredUsd('539.99'), { minor: '53999', decimal: '539.99' });
  assert.deepEqual(parseStructuredUsd('1039.5'), { minor: '103950', decimal: '1039.50' });

  assert.deepEqual(parseUsdDisplay('$539'), { minor: '53900', decimal: '539.00' });
  assert.deepEqual(parseUsdDisplay('$539.9'), { minor: '53990', decimal: '539.90' });
  assert.deepEqual(parseUsdDisplay('$539.99'), { minor: '53999', decimal: '539.99' });
  assert.deepEqual(parseUsdDisplay('$1,039.50'), { minor: '103950', decimal: '1039.50' });
  assert.deepEqual(parseUsdDisplay('$12,345.00'), { minor: '1234500', decimal: '12345.00' });
  assert.deepEqual(parseUsdDisplay('$1,000,000'), { minor: '100000000', decimal: '1000000.00' });

  // Numeric, structured string and display text agree by exact minor units.
  assert.ok(sameUsdAmount(parseStructuredUsd(1039.5), parseUsdDisplay('$1,039.50')));
  assert.ok(sameUsdAmount(parseStructuredUsd('539.90'), parseUsdDisplay('$539.9')));
  assert.equal(formatMinorUsd('53999'), '539.99');
  assert.equal(formatMinorUsd('50'), '0.50');
});

test('US money rejects malformed grouping, excess precision, nonpositive and mixed text', () => {
  const invalidStructured: unknown[] = [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    539.999,
    '539.999',
    '539.',
    '.99',
    '0539.99',
    '539,99',
    '1,039.50',
    '$539.99',
    'USD 539.99',
    '',
    undefined,
    null,
    true,
    {},
  ];
  for (const value of invalidStructured) {
    assert.equal(parseStructuredUsd(value), null, `expected structured rejection: ${String(value)}`);
  }
  const invalidDisplay = [
    '',
    '$0',
    '$0.00',
    '$-1.00',
    '-$1.00',
    '$539.999',
    '$539.',
    '$5,39.99',
    '$12,34',
    '$01.00',
    '539.99',
    'USD 539.99',
    '$539.99 - $549.99',
    '$539.99 each',
    '$539.99 USD',
    '€539.99',
    '£539.99',
  ];
  for (const value of invalidDisplay) {
    assert.equal(parseUsdDisplay(value), null, `expected display rejection: ${value}`);
  }
});

test('priceValidUntil uses date-only civil dates in the reviewed timezone and respects timestamp offsets', () => {
  const capture = (verifiedAt: string): Capture => ({
    requestKey: 'product:1',
    url: 'https://example.test/product',
    finalUrl: 'https://example.test/product',
    status: 200,
    bytes: new Uint8Array(1),
    fetchedAt: verifiedAt,
    verifiedAt,
  });
  // 2026-12-21T03:00Z is still Dec 20 22:00 in New York.
  assert.equal(evaluatePriceValidUntil('2026-12-21', capture('2026-12-21T03:00:00.000Z'), 'America/New_York'), 'valid');
  // End of Dec 21 Eastern is still within the date-only validity.
  assert.equal(evaluatePriceValidUntil('2026-12-21', capture('2026-12-22T04:59:00.000Z'), 'America/New_York'), 'valid');
  assert.equal(evaluatePriceValidUntil('2026-12-21', capture('2026-12-22T05:00:00.000Z'), 'America/New_York'), 'expired');
  // Explicit offset timestamp is an instant.
  assert.equal(evaluatePriceValidUntil('2026-12-20T18:00:00-05:00', capture('2026-12-20T23:00:00.000Z'), 'America/New_York'), 'valid');
  assert.equal(evaluatePriceValidUntil('2026-12-20T18:00:00-05:00', capture('2026-12-20T23:00:01.000Z'), 'America/New_York'), 'expired');
  assert.equal(evaluatePriceValidUntil(undefined, capture('2026-12-21T03:00:00.000Z'), 'America/New_York'), 'valid');
  assert.equal(evaluatePriceValidUntil('2026-02-30', capture('2026-12-21T03:00:00.000Z'), 'America/New_York'), 'invalid');
  assert.equal(evaluatePriceValidUntil('2026-12-21T12:00:00', capture('2026-12-21T03:00:00.000Z'), 'America/New_York'), 'invalid');
  assert.equal(evaluatePriceValidUntil(123, capture('2026-12-21T03:00:00.000Z'), 'America/New_York'), 'invalid');
});
