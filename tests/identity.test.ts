import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMpnFromTitle, normalizeMpn } from '../src/domain/identity.ts';

test('normalizeMpn handles whitespace, case and Unicode compatibility forms', () => {
  assert.equal(normalizeMpn('  dual-rtx5060ti-o16g  '), 'DUAL-RTX5060TI-O16G');
  assert.equal(normalizeMpn('NE7506TS19T1-GB2061S'), 'NE7506TS19T1-GB2061S');
  assert.equal(normalizeMpn('ＧＶ－Ｎ５０７ＴＧＡＭＩＮＧ'), 'GV-N507TGAMING');
});

test('extractMpnFromTitle reads bracket and trailing parenthesis MPNs', () => {
  assert.equal(
    extractMpnFromTitle('Видеокарта ASUS NVIDIA GeForce RTX 5060TI Dual 16ГБ [dual-rtx5060ti-o16g]'),
    'DUAL-RTX5060TI-O16G',
  );
  assert.equal(
    extractMpnFromTitle('Видеокарта NVIDIA GeForce RTX 3060 Palit Infinity 2 OC 12GB (NE63060U19K9-PG190L)'),
    'NE63060U19K9-PG190L',
  );
  assert.equal(extractMpnFromTitle('Видеокарта без кода'), null);
});
