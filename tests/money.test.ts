import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney, minorUnits, parseMoney } from '../src/domain/money.ts';

test('minorUnits converts exact decimal strings without floating point', () => {
  assert.equal(minorUnits('119990.00', 2), '11999000');
  assert.equal(minorUnits('0.5', 2), '50');
  assert.equal(minorUnits('1234', 2), '123400');
  assert.equal(minorUnits('0', 2), '0');
});

test('minorUnits rejects malformed amounts, excess precision and overflow', () => {
  assert.throws(() => minorUnits('1 000', 2));
  assert.throws(() => minorUnits('1,50', 2));
  assert.throws(() => minorUnits('1.999', 2));
  assert.throws(() => minorUnits('-1', 2));
  assert.throws(() => minorUnits('999999999999999999999999', 2));
});

test('parseMoney rejects zero purchase prices and unsupported currencies', () => {
  assert.throws(() => parseMoney('0.00', 'RUB'));
  assert.throws(() => parseMoney('10.00', 'XXX'));
  assert.deepEqual(parseMoney('119990.00', 'RUB'), { minor: '11999000', currency: 'RUB' });
  assert.deepEqual(parseMoney('0.00', 'RUB', { allowZero: true }), { minor: '0', currency: 'RUB' });
});

test('formatMoney renders RUB amounts deterministically', () => {
  assert.equal(formatMoney('11999000', 'RUB'), '119 990 ₽');
  assert.equal(formatMoney('12550000', 'RUB'), '125 500 ₽');
  assert.equal(formatMoney('12345', 'RUB'), '123,45 ₽');
});
