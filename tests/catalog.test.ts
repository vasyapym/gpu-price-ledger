import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogFixtureSchema, type CatalogFixture } from '../src/contracts.ts';
import { normalizeMpn } from '../src/domain/identity.ts';
import {
  buildMarketConfig,
  loadMarketConfig,
  selectCatalog,
} from '../src/domain/market-config.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { assertSourceLock, readCatalogs, readLock } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';

test('the single catalog starts with the reviewed union and has unique rows', () => {
  const catalogs = readCatalogs();
  assert.equal(catalogs.length, 1);
  const catalog = catalogs[0]!;
  assert.equal(catalog.version, '2');
  assert.deepEqual(catalog.families.slice(0, 4).map((row) => row.slug), [
    'nvidia-geforce-rtx-3060',
    'nvidia-geforce-rtx-5060',
    'nvidia-geforce-rtx-5060-ti',
    'nvidia-geforce-rtx-5070-ti',
  ]);
  assert.deepEqual(catalog.configs.slice(0, 4).map((row) => row.slug), [
    'rtx-3060-12gb-gddr6-desktop',
    'rtx-5060-8gb-gddr7-desktop',
    'rtx-5060-ti-16gb-gddr7-desktop',
    'rtx-5070-ti-16gb-gddr7-desktop',
  ]);
  assert.deepEqual(catalog.boards.slice(0, 6).map((row) => row.slug), [
    'palit-rtx3060-infinity-2-oc-12gb',
    'asus-dual-rtx5060ti-o16g',
    'gigabyte-rtx5070ti-gaming-oc-16gb',
    'pny-rtx-5060-8gb-oc-dual-fan',
    'asus-prime-rtx-5060-8gb-oc',
    'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
  ]);
  assert.equal(new Set(catalog.families.map((row) => row.slug)).size, catalog.families.length);
  assert.equal(new Set(catalog.configs.map((row) => row.slug)).size, catalog.configs.length);
  assert.equal(new Set(catalog.boards.map((row) => row.slug)).size, catalog.boards.length);
  const mpns = catalog.boards.flatMap((board) =>
    board.identifiers
      .filter((id) => id.kind === 'mpn' && id.namespace === 'global')
      .map((id) => normalizeMpn(id.value)),
  );
  assert.equal(new Set(mpns).size, catalog.boards.length);
  const familySlugs = new Set(catalog.families.map((row) => row.slug));
  for (const config of catalog.configs) assert.ok(familySlugs.has(config.familySlug), config.slug);
  const configSlugs = new Set(catalog.configs.map((row) => row.slug));
  for (const board of catalog.boards) assert.ok(configSlugs.has(board.configSlug), board.slug);
});

test('an appended board changes no deployment and no source digest', async () => {
  const catalogs = readCatalogs();
  const grown: CatalogFixture = catalogFixtureSchema.parse(structuredClone(catalogs[0]!));
  grown.families.push({ slug: 'test-family', vendor: 'Test', model: 'Test GPU' });
  grown.configs.push({
    slug: 'test-config',
    familySlug: 'test-family',
    vramMiB: 4096,
    memoryType: 'GDDR6',
    form: 'desktop',
  });
  grown.boards.push({
    slug: 'test-board',
    configSlug: 'test-config',
    brand: 'Test',
    variant: 'Base',
    revision: '',
    identifiers: [{ kind: 'mpn', namespace: 'global', value: 'TEST-NEW-MPN' }],
  });
  for (const marketKey of ['ru-moscow', 'us-online'] as const) {
    const baseline = await loadMarketConfig(marketKey);
    const mpns = baseline.sourceKeys.flatMap((key) =>
      baseline.sources[key]!.items.map((item) => item.mpn),
    );
    assert.deepEqual(
      selectCatalog([grown], mpns, baseline.catalog.version),
      baseline.catalog,
      marketKey,
    );
    const config = buildMarketConfig(marketKey, {
      sources: SOURCES,
      catalogs: [grown],
      lock: readLock(),
    });
    assert.deepEqual(config.catalog, baseline.catalog, marketKey);
    assert.equal(config.provisionDigest, baseline.provisionDigest, marketKey);
    for (const key of baseline.sourceKeys) {
      assert.equal(config.sources[key]!.contractDigest, baseline.sources[key]!.contractDigest, key);
      assert.equal(config.boundary(key).boundaryDigest, baseline.boundary(key).boundaryDigest, key);
    }
  }
  const grownDigests = releasesOf(SOURCES, [grown]).map((release) => release.contractDigest);
  const locked = assertSourceLock().map((release) => release.contractDigest);
  assert.deepEqual(grownDigests, locked);
});
