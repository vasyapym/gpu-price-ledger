import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADR_0003_POLICY,
  defineSource,
  type SourceDefinition,
} from '../src/sources/define.ts';
import { matchScopeRegion } from '../src/sources/region.ts';
import { SOURCES } from '../src/sources/registry.ts';

const valid: SourceDefinition = {
  key: 'testsource',
  release: 1,
  status: 'active',
  market: 'us-online',
  storeName: 'Test Source',
  homepage: 'https://example.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:test',
  itemUrlProblem: () => null,
  items: [{ mpn: 'TEST-MPN', productId: '1', url: 'https://example.com/p/1' }],
  adapter: { version: '1.0.0', make: () => { throw new Error('unused'); } },
  verifyRegion: matchScopeRegion,
};

test('all seven registry sources start at release 1 and active', () => {
  assert.equal(SOURCES.length, 7);
  for (const source of SOURCES) {
    assert.equal(source.release, 1, source.key);
    assert.equal(source.status, 'active', source.key);
  }
});

test('defineSource refuses a non-positive or non-integer release', () => {
  for (const release of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => defineSource({ ...valid, release }), /release must be a positive integer/);
  }
  assert.ok(defineSource(valid));
});
