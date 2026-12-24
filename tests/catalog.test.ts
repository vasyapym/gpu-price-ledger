import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { catalogFixtureSchema, type CatalogFixture } from '../src/contracts.ts';
import { normalizeMpn } from '../src/domain/identity.ts';
import {
  readDeploymentCatalog,
  reviewedDescriptorForDeployment,
  reviewedDescriptorForMarket,
} from '../src/domain/reviewed-config.ts';
import { loadReviewedConfigSnapshot } from '../scripts/lib/logical-backup.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { assertSourceLock, readCatalogs } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';

const RETIRED = [
  ['ru-moscow', 2031, '4bdaa382ea45362e7756cd4b79183a599f229c9db2f8c22d217635c0b752e590'],
  ['us-online', 1955, '772c6695386670e2acddfcec4a9158206605aa50e6b94fde228fca1629344bf0'],
  ['ru-moscow-r5', 727, '2529f9a2d0af36ebcfb1536541b1c4d83295c6df01c7d222ba5f9c1536de72d2'],
] as const;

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

test('each deployment selection reproduces its retired catalog file byte for byte', async () => {
  for (const [deploymentKey, bytes, sha] of RETIRED) {
    const snapshot = await loadReviewedConfigSnapshot(undefined, { deploymentKey });
    assert.equal(snapshot.catalogRaw.length, bytes, deploymentKey);
    assert.equal(snapshot.catalogSha256, sha, deploymentKey);
    assert.equal(snapshot.config.catalogDigest, snapshot.config.descriptor.pins.catalogDigest, deploymentKey);
    assert.equal(snapshot.config.provisionDigest, snapshot.config.descriptor.pins.provisionDigest, deploymentKey);
  }
});

test('an appended board changes no deployment and no source digest', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-catalog-'));
  try {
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
    await mkdir(path.join(dir, 'data'), { recursive: true });
    await writeFile(path.join(dir, 'data', 'catalog.json'), `${JSON.stringify(grown, null, 2)}\n`, 'utf8');
    for (const descriptor of [
      reviewedDescriptorForMarket('ru-moscow'),
      reviewedDescriptorForMarket('us-online'),
      reviewedDescriptorForDeployment('ru-moscow-r5'),
    ]) {
      assert.deepEqual(await readDeploymentCatalog(descriptor, dir), await readDeploymentCatalog(descriptor));
    }
    const grownDigests = releasesOf(SOURCES, [grown]).map((release) => release.contractDigest);
    const locked = assertSourceLock().map((release) => release.contractDigest);
    assert.deepEqual(grownDigests, locked);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
