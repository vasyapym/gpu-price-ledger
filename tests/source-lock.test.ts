import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { catalogFixtureSchema, type CatalogFixture } from '../src/contracts.ts';
import {
  canonicalJson as copiedCanonicalJson,
  digestValue as copiedDigestValue,
} from '../src/domain/canonical-json.ts';
import { DailyError } from '../src/domain/errors.ts';
import { marketFor } from '../src/markets.ts';
import { boardIndex, releasesOf, sourceContract, type SourceRelease } from '../src/sources/contract.ts';
import {
  ADR_0003_POLICY,
  defineSource,
  type SourceDefinition,
} from '../src/sources/define.ts';
import {
  LOCK_FILE,
  assertSourceLock,
  extendLock,
  formatLock,
  parseLock,
  readCatalogs,
  readLock,
  writeSourceLock,
  type SourceLock,
} from '../src/sources/lock.ts';
import { matchScopeRegion, moscowOnlyRegion } from '../src/sources/region.ts';
import { sourceDefinition, SOURCES } from '../src/sources/registry.ts';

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

const catalogs = readCatalogs();
const releases = releasesOf(SOURCES, catalogs);
const cloneCatalogs = (): CatalogFixture[] => catalogFixtureSchema.array().parse(catalogs);
const digestOf = (list: readonly SourceRelease[], key: string): string => {
  const found = list.find((release) => release.key === key);
  assert.ok(found, key);
  return found.contractDigest;
};
const realLock = (): Record<string, string> =>
  Object.fromEntries(releases.map((release) => [`${release.key}@${release.release}`, release.contractDigest]));
const rel = (key: string, release: number, digest = 'a'.repeat(64)): SourceRelease => ({
  key,
  release,
  contract: releases[0]!.contract,
  contractDigest: digest,
});

function runLockCommand(file?: string) {
  const args = ['--import', 'tsx', 'scripts/source-lock.ts', ...(file === undefined ? [] : [file])];
  return spawnSync(process.execPath, args, { cwd: path.resolve('.'), encoding: 'utf8' });
}

test('all registry sources are active with a positive integer release', () => {
  for (const source of SOURCES) {
    assert.ok(Number.isSafeInteger(source.release) && source.release >= 1, source.key);
    assert.equal(source.status, 'active', source.key);
  }
});

test('defineSource refuses a non-positive or non-integer release', () => {
  for (const release of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => defineSource({ ...valid, release }), /release must be a positive integer/);
  }
  assert.ok(defineSource(valid));
});

test('a new source, a new board and an extra SKU leave existing digests unchanged', () => {
  const withBoard = cloneCatalogs();
  withBoard[0]!.boards.push({
    slug: 'new-board',
    configSlug: 'rtx-3060-12gb-gddr6-desktop',
    brand: 'New',
    variant: 'New',
    revision: '',
    identifiers: [{ kind: 'mpn', namespace: 'global', value: 'NEW-MPN-9000' }],
  });
  const boardReleases = releasesOf(SOURCES, withBoard);
  for (const release of releases) {
    assert.equal(digestOf(boardReleases, release.key), release.contractDigest, release.key);
  }

  const withSku = cloneCatalogs();
  withSku[0]!.boards[0]!.identifiers.push({ kind: 'sku', namespace: 'test', value: 'EXTRA-SKU' });
  const skuReleases = releasesOf(SOURCES, withSku);
  for (const release of releases) {
    assert.equal(digestOf(skuReleases, release.key), release.contractDigest, release.key);
  }

  const eighth = defineSource({
    ...valid,
    key: 'newstore',
    storeName: 'New Store',
    homepage: 'https://newstore.example',
    items: [{ mpn: 'G506T-16V2CBP', productId: '1', url: 'https://newstore.example/p/1' }],
  });
  const eighthReleases = releasesOf([...SOURCES, eighth], catalogs);
  for (const release of releases) {
    assert.equal(digestOf(eighthReleases, release.key), release.contractDigest, release.key);
  }
  assert.ok(eighthReleases.some((release) => release.key === 'newstore'));
});

test('status, itemUrlProblem and inspectCapture are outside the digest', () => {
  const boards = boardIndex(catalogs);
  for (const source of SOURCES) {
    const changed: SourceDefinition = {
      ...source,
      status: source.status === 'active' ? 'paused' : 'active',
      itemUrlProblem: () => 'different problem',
      inspectCapture: () => ({ authoritativePaths: {}, selectedDiagnostics: {}, issues: [] }),
    };
    const market = marketFor(source.market);
    assert.equal(
      copiedDigestValue(sourceContract(changed, market, boards)),
      copiedDigestValue(sourceContract(source, market, boards)),
      source.key,
    );
  }
});

test('every contract input changes the digest', () => {
  const boards = boardIndex(catalogs);
  const regard = sourceDefinition('regard');
  const market = marketFor(regard.market);
  const base = copiedDigestValue(sourceContract(regard, market, boards));
  const { publicLink: _omit, ...withoutLink } = regard;
  const variants: Array<[string, () => string]> = [
    ['release', () => copiedDigestValue(sourceContract({ ...regard, release: regard.release + 1 }, market, boards))],
    ['storeName', () => copiedDigestValue(sourceContract({ ...regard, storeName: 'Другой' }, market, boards))],
    ['url', () => copiedDigestValue(sourceContract({
      ...regard,
      items: [{ ...regard.items[0]!, url: 'https://www.regard.ru/product/795365/other' }, ...regard.items.slice(1)],
    }, market, boards))],
    ['header', () => copiedDigestValue(sourceContract({ ...regard, requestHeaders: { 'X-Test': '1' } }, market, boards))],
    ['adapter', () => copiedDigestValue(sourceContract({
      ...regard, adapter: { ...regard.adapter, version: '9.9.9' },
    }, market, boards))],
    ['region', () => copiedDigestValue(sourceContract({ ...regard, verifyRegion: moscowOnlyRegion }, market, boards))],
    ['publicLink', () => copiedDigestValue(sourceContract(withoutLink, market, boards))],
    ['market', () => copiedDigestValue(sourceContract(regard, { ...market, displayName: 'Москва 2' }, boards))],
  ];
  for (const [label, compute] of variants) assert.notEqual(compute(), base, label);

  const variantCatalogs = cloneCatalogs();
  variantCatalogs[0]!.boards.find((board) => board.slug === 'palit-rtx3060-infinity-2-oc-12gb')!.variant = 'Different';
  assert.notEqual(
    copiedDigestValue(sourceContract(regard, market, boardIndex(variantCatalogs))),
    base,
    'board variant',
  );
  const vramCatalogs = cloneCatalogs();
  vramCatalogs[0]!.configs.find((config) => config.slug === 'rtx-3060-12gb-gddr6-desktop')!.vramMiB = 24576;
  assert.notEqual(
    copiedDigestValue(sourceContract(regard, market, boardIndex(vramCatalogs))),
    base,
    'board config VRAM',
  );
});

test('canonical JSON and digest functions are stable for representative values', () => {
  for (const [sample, canonical, digest] of [
    [null, 'null', '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b'],
    [1, '1', '6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b'],
    ['x', '"x"', 'ba2df4903a2c14e86dc3bcca58911b44ac1d2514b7227bf6eb08cfb978f55a1b'],
    [true, 'true', 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b'],
    [[1, 'a'], '[1,"a"]', '2010945388e2de98f5651051478912aa4ff38bb13a2cdb1a2c257bb97fbf98ff'],
    [{ b: 1, a: [null] }, '{"a":[null],"b":1}', '1bf05c0d625a0ef02a68ac100ecae45da7763ccc9dd8f7e46c28256467f2e58d'],
  ] as const) {
    assert.equal(copiedCanonicalJson(sample), canonical);
    assert.equal(copiedDigestValue(sample), digest);
  }
});

test('the committed lock file passes, is canonical and lists every current release', async () => {
  const locked = readLock();
  const current = realLock();
  for (const [id, digest] of Object.entries(current)) assert.equal(locked[id], digest, id);
  const currentIds = new Set(Object.keys(current));
  assert.deepEqual(
    Object.keys(locked).filter((id) => !currentIds.has(id)).sort(),
    ['citilink@1', 'compuzone@1', 'compuzone@2', 'jarhearts@1', 'kns@1', 'pckoubou@1', 'pcnation@1', 'regard@1', 'regard@2'],
  );
  assert.equal(formatLock(locked), await readFile(LOCK_FILE, 'utf8'));
  assert.equal(assertSourceLock().length, SOURCES.length);
});

test('a new release and a new store append after unchanged lines', () => {
  const lock = realLock();
  const grown = releases.map((release) => release.key === 'beachaudio'
    ? { ...release, release: 2, contractDigest: 'b'.repeat(64) }
    : release);
  grown.push(rel('newstore', 1, 'c'.repeat(64)));
  const { lock: next, appended } = extendLock(lock, grown);
  assert.deepEqual(appended, ['beachaudio@2', 'newstore@1']);
  for (const [id, digest] of Object.entries(lock)) assert.equal(next[id], digest);
  assert.equal(next['beachaudio@2'], 'b'.repeat(64));
  assert.equal(next['newstore@1'], 'c'.repeat(64));
});

test('a contract changed after locking is refused', () => {
  const lock = realLock();
  const changed = releases.map((release) => release.key === 'beachaudio'
    ? { ...release, contractDigest: 'd'.repeat(64) }
    : release);
  assert.throws(() => extendLock(lock, changed), /changed after it was locked; set release 2/);
});

test('older, skipped and orphaned entries are refused', () => {
  assert.throws(() => extendLock({ 'testsource@2': 'a'.repeat(64) }, [rel('testsource', 1)]), /out of order/);
  assert.throws(() => extendLock({ 'testsource@1': 'a'.repeat(64) }, [rel('testsource', 3)]), /out of order/);
  assert.throws(() => extendLock({ 'ghost@1': 'a'.repeat(64) }, [rel('testsource', 1)]), /left the registry/);
});

test('malformed lock files and missing files are refused', () => {
  const good = formatLock({ 'regard@1': 'a'.repeat(64) });
  assert.equal(parseLock(good)['regard@1'], 'a'.repeat(64));
  assert.throws(() => parseLock('not json'), /not valid JSON/);
  assert.throws(() => parseLock('[]\n'), /flat object/);
  assert.throws(() => parseLock(JSON.stringify({ regard: 'a'.repeat(64) })), /bad release id/);
  assert.throws(() => parseLock(JSON.stringify({ 'regard@1': 'xyz' })), /bad digest/);
  const duplicate = `{\n  "regard@1": "${'a'.repeat(64)}",\n  "regard@1": "${'a'.repeat(64)}"\n}\n`;
  assert.throws(() => parseLock(duplicate), /not canonical/);
  assert.throws(() => parseLock('{"regard@1": "' + 'a'.repeat(64) + '"}'), /not canonical/);
  assert.throws(() => readLock('/nonexistent/sources.lock.json'), /cannot read/);
});

test('the source:lock command appends nothing on the committed lock', () => {
  const result = runLockCommand();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '{"appended":[]}');
});

test('the source:lock command refuses an altered lock without writing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'source-lock-'));
  try {
    const file = path.join(dir, 'sources.lock.json');
    const lock: SourceLock = { ...readLock(), 'regard@3': 'e'.repeat(64) };
    await writeFile(file, formatLock(lock), 'utf8');
    const before = await readFile(file, 'utf8');
    const result = runLockCommand(file);
    assert.equal(result.status, 4);
    const payload = JSON.parse(result.stderr) as { status: string; code: string; message: string };
    assert.equal(payload.status, 'refused');
    assert.equal(payload.code, 'CONFIG_DRIFT');
    assert.equal(await readFile(file, 'utf8'), before);
    assert.throws(
      () => assertSourceLock(file),
      (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
    );
    assert.throws(() => writeSourceLock(file), /changed after it was locked/);
    assert.equal(await readFile(file, 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
