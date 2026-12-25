import test from 'node:test';
import assert from 'node:assert/strict';
import { DailyError } from '../src/domain/errors.ts';
import { loadReviewedConfig, type NormalizedSourceConfig } from '../src/domain/reviewed-config.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { readCatalogs, readLock, type SourceLock } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';
import { reviewedSource, reviewedSourcesOf, sourcesFor } from '../src/sources/reviewed.ts';

const NORMALIZED_FIELDS: readonly (keyof NormalizedSourceConfig)[] = [
  'key',
  'sourceKey',
  'storeName',
  'homepage',
  'enabled',
  'policyVersion',
  'rights',
  'trustClass',
  'locale',
  'channel',
  'assortment',
  'boundaryVersion',
  'region',
  'requestContextId',
  'sellerKey',
  'items',
];

test('registry-backed sources group into markets in SOURCES order, all statuses', () => {
  assert.deepEqual(
    sourcesFor('ru-moscow').map((source) => source.key),
    ['regard', 'citilink', 'kns'],
  );
  assert.deepEqual(
    sourcesFor('us-online').map((source) => source.key),
    ['beachaudio', 'hssl', 'staples', 'asus-eshop-us'],
  );
  for (const marketKey of ['ru-moscow', 'us-online'] as const) {
    const expected = SOURCES.filter((source) => source.market === marketKey);
    const actual = sourcesFor(marketKey);
    assert.deepEqual(actual.map((source) => source.key), expected.map((source) => source.key));
    assert.deepEqual(actual.map((source) => source.status), expected.map((source) => source.status));
    assert.deepEqual(actual.map((source) => source.market.key), expected.map(() => marketKey));
  }
});

test('v2 sources equal v1 normalized source configs for every deployment', async () => {
  const deployments = [
    { marketKey: 'ru-moscow', deploymentKey: undefined },
    { marketKey: 'us-online', deploymentKey: undefined },
    { marketKey: 'ru-moscow', deploymentKey: 'ru-moscow-r5' },
  ] as const;
  for (const deployment of deployments) {
    const v1 = await loadReviewedConfig({
      marketKey: deployment.marketKey,
      ...(deployment.deploymentKey ? { deploymentKey: deployment.deploymentKey } : {}),
    });
    for (const key of Object.keys(v1.sources)) {
      const v2 = reviewedSource(key);
      assert.equal(v2.market.key, deployment.marketKey);
      const expected = v1.sources[key]!;
      for (const field of NORMALIZED_FIELDS) {
        assert.deepEqual(v2[field], expected[field], `${deployment.deploymentKey ?? deployment.marketKey} ${key}.${field}`);
      }
      assert.deepEqual(v2.items.map((item) => item.key), expected.items.map((item) => item.key));
    }
  }
});

test('contract digests equal the lock, boundary version equals release and listingRows is kns-only', () => {
  const lock = readLock();
  const releases = releasesOf(SOURCES, readCatalogs());
  for (const definition of SOURCES) {
    const source = reviewedSource(definition.key);
    const release = releases.find((item) => item.key === definition.key)!;
    assert.equal(source.contractDigest, lock[`${definition.key}@${definition.release}`]);
    assert.equal(source.contractDigest, release.contractDigest);
    assert.deepEqual(source.contract, release.contract);
    assert.equal(source.release, definition.release);
    assert.equal(source.boundaryVersion, source.release);
    assert.equal(source.adapterBuild, release.contract.adapterBuild);
  }
  assert.deepEqual(
    SOURCES.filter((definition) => reviewedSource(definition.key).listingRows).map((definition) => definition.key),
    ['kns'],
  );
});

test('reviewedSource throws UNKNOWN_SOURCE for an unregistered key', () => {
  assert.throws(
    () => reviewedSource('nope'),
    (error: unknown) => error instanceof DailyError && error.code === 'UNKNOWN_SOURCE',
  );
});

test('tampered or missing lock entries throw CONFIG_DRIFT before building sources', () => {
  const catalogs = readCatalogs();
  const lock = readLock();
  const tampered: SourceLock = { ...lock, [`regard@1`]: 'f'.repeat(64) };
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, tampered),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
  const missing: Record<string, string> = { ...lock };
  delete missing['regard@1'];
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, missing),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, { ...lock, [`kns@2`]: 'a'.repeat(64) }),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
});
