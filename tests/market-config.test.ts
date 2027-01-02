import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { catalogFixtureSchema, type CatalogFixture } from '../src/contracts.ts';
import { DailyError } from '../src/domain/errors.ts';
import {
  buildMarketConfig,
  loadMarketConfig,
  marketIdentity,
  type MarketConfig,
} from '../src/domain/market-config.ts';
import { REVIEWED_SAFETY_POLICY } from '../src/domain/boundary.ts';
import {
  createInitialDatabaseProfileGuard,
  getLedgerIdentity,
} from '../src/domain/profile-guard.ts';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { SimulationClock } from '../src/domain/daily-simulation.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import {
  MARKETS,
  liveLanguageHeader,
  marketDatabaseUrl,
  marketDatabaseUrlsFromEnv,
  marketFor,
} from '../src/markets.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { formatLock, readCatalogs, readLock, type SourceLock } from '../src/sources/lock.ts';
import { SOURCES, sourceKeysFor } from '../src/sources/registry.ts';
import type { SourceDefinition } from '../src/sources/define.ts';
import { REVIEWED_SCOPE } from '../src/sources/kns/request.ts';
import { StrictKnsDailyAdapter } from '../src/sources/kns/daily-adapter.ts';

test('per market: deployment equals market, every boundary is format 3 with release and digest', async () => {
  for (const marketKey of ['us-online', 'ru-moscow'] as const) {
    const config = await loadMarketConfig(marketKey);
    assert.equal(config.format, 2);
    assert.equal(config.marketKey, marketKey);
    assert.deepEqual(config.sourceKeys, sourceKeysFor(marketKey));
    assert.deepEqual(Object.keys(config.sources), sourceKeysFor(marketKey));
    for (const key of config.sourceKeys) {
      const source = config.sources[key]!;
      const { boundary, boundaryDigest } = config.boundary(key);
      assert.equal(boundary.format, 3);
      assert.equal(boundary.release, source.release);
      assert.equal(boundary.contractDigest, source.contractDigest);
      assert.equal(boundary.marketKey, marketKey);
      assert.equal(boundary.scope.boundaryVersion, source.release);
      assert.match(boundaryDigest, /^[0-9a-f]{64}$/);
    }
  }
});

function grownCatalog(base: CatalogFixture): CatalogFixture {
  const grown: CatalogFixture = catalogFixtureSchema.parse(structuredClone(base));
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
  return grown;
}

function bumpedSources(key: string, release: number, extraItem?: SourceDefinition['items'][number]): readonly SourceDefinition[] {
  return SOURCES.map((source) =>
    source.key === key
      ? { ...source, release, ...(extraItem ? { items: [...source.items, extraItem] } : {}) }
      : source,
  );
}

function bumpLock(sources: readonly SourceDefinition[], catalogs: readonly CatalogFixture[], id: string): SourceLock {
  const digest = releasesOf(sources, catalogs).find((release) => `${release.key}@${release.release}` === id)!.contractDigest;
  return { ...readLock(), [id]: digest };
}

test('rule 2: a new board and item on another source change no other contract or boundary digest', () => {
  const baseline = buildMarketConfig('ru-moscow', {
    sources: SOURCES,
    catalogs: readCatalogs(),
    lock: readLock(),
  });
  const catalogs = [grownCatalog(readCatalogs()[0]!)];
  const sources = bumpedSources('citilink', 2, {
    mpn: 'TEST-NEW-MPN',
    productId: '999999',
    url: 'https://www.citilink.ru/product/new-999999/',
  });
  const lock = bumpLock(sources, catalogs, 'citilink@2');
  const grown = buildMarketConfig('ru-moscow', { sources, catalogs, lock });
  for (const key of ['regard', 'kns']) {
    assert.equal(grown.sources[key]!.contractDigest, baseline.sources[key]!.contractDigest);
    assert.equal(grown.boundary(key).boundaryDigest, baseline.boundary(key).boundaryDigest);
  }
  assert.notEqual(grown.sources['citilink']!.contractDigest, baseline.sources['citilink']!.contractDigest);
  assert.notEqual(grown.boundary('citilink').boundaryDigest, baseline.boundary('citilink').boundaryDigest);
});

test('market identity is stable across a source release bump and changes with market fields', async () => {
  const baseline = await loadMarketConfig('us-online');
  const catalogs = readCatalogs();
  const sources = bumpedSources('beachaudio', 2);
  const lock = bumpLock(sources, catalogs, 'beachaudio@2');
  const bumped: MarketConfig = buildMarketConfig('us-online', { sources, catalogs, lock });
  const identity = marketIdentity(marketFor('us-online'), REVIEWED_SAFETY_POLICY);
  assert.equal(baseline.provisionDigest, identity);
  assert.equal(bumped.provisionDigest, identity);
  assert.equal(bumped.boundary('beachaudio').boundary.release, 2);
  assert.notEqual(
    marketIdentity({ ...marketFor('us-online'), displayName: 'Elsewhere' }, REVIEWED_SAFETY_POLICY),
    identity,
  );
  assert.notEqual(
    marketIdentity({ ...marketFor('us-online'), currency: 'EUR' }, REVIEWED_SAFETY_POLICY),
    identity,
  );
  assert.notEqual(
    marketIdentity(marketFor('us-online'), { ...REVIEWED_SAFETY_POLICY, maxDispatchesPerKey: 1 }),
    identity,
  );
});

test('liveLanguageHeader equals the frozen expected values and KNS accepts the Moscow boundary scope', async () => {
  const expected: Readonly<Record<'ru-moscow' | 'us-online', string>> = {
    'ru-moscow': 'ru-RU,ru;q=0.9',
    'us-online': 'en-US,en;q=0.9',
  };
  for (const marketKey of ['ru-moscow', 'us-online'] as const) {
    assert.equal(liveLanguageHeader(marketFor(marketKey)), expected[marketKey]);
  }
  const config = await loadMarketConfig('ru-moscow');
  const boundary = config.boundary('kns').boundary;
  assert.deepEqual(boundary.scope, REVIEWED_SCOPE);
  const bytes = await readFile(path.resolve('fixtures/sources/kns/pages/2026-12-21/product-758716.html'));
  const page = new StrictKnsDailyAdapter('1.0.0').decode(boundary.scope, {
    requestKey: boundary.expectedRequests[0]!.key,
    url: boundary.expectedRequests[0]!.url,
    finalUrl: boundary.expectedRequests[0]!.url,
    status: 200,
    bytes,
    fetchedAt: '2026-12-21T09:00:00.000Z',
    verifiedAt: '2026-12-21T09:00:00.000Z',
  });
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
});

test('loadMarketConfig refuses lock drift from a temp lock file before returning a config', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-market-lock-'));
  try {
    const lock = { ...readLock(), [`regard@3`]: 'f'.repeat(64) };
    const file = path.join(dir, 'sources.lock.json');
    await writeFile(file, formatLock(lock), 'utf8');
    await assert.rejects(
      () => loadMarketConfig('ru-moscow', { lockFile: file }),
      (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
    );
    const missing: Record<string, string> = { ...readLock() };
    delete missing['kns@2'];
    await writeFile(file, formatLock(missing), 'utf8');
    await assert.rejects(
      () => loadMarketConfig('ru-moscow', { lockFile: file }),
      (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('each market exposes distinct database and evidence root env names; single-market prefers per-market env and combined ignores DATABASE_URL', () => {
  const databaseEnvs = MARKETS.map((market) => market.databaseEnv);
  const evidenceRootEnvs = MARKETS.map((market) => market.evidenceRootEnv);
  assert.equal(new Set(databaseEnvs).size, MARKETS.length);
  assert.equal(new Set(evidenceRootEnvs).size, MARKETS.length);
  assert.ok(databaseEnvs.every((name) => name.startsWith('GPU_LEDGER_') && name.endsWith('_DATABASE_URL')));
  assert.ok(evidenceRootEnvs.every((name) => name.startsWith('GPU_LEDGER_') && name.endsWith('_EVIDENCE_DIR')));
  assert.equal(marketFor('us-online').databaseEnv, 'GPU_LEDGER_US_DATABASE_URL');
  assert.equal(marketFor('ru-moscow').databaseEnv, 'GPU_LEDGER_RU_DATABASE_URL');
  assert.equal(marketFor('us-online').evidenceRootEnv, 'GPU_LEDGER_US_EVIDENCE_DIR');
  assert.equal(marketFor('ru-moscow').evidenceRootEnv, 'GPU_LEDGER_RU_EVIDENCE_DIR');

  const both = {
    DATABASE_URL: 'postgresql://fallback@localhost/fallback',
    GPU_LEDGER_US_DATABASE_URL: 'postgresql://us@localhost/us',
    GPU_LEDGER_RU_DATABASE_URL: '  postgresql://ru@localhost/ru  ',
  };
  assert.equal(marketDatabaseUrl('us-online', both), 'postgresql://us@localhost/us');
  assert.equal(marketDatabaseUrl('ru-moscow', both), 'postgresql://ru@localhost/ru');
  assert.equal(
    marketDatabaseUrl('us-online', { DATABASE_URL: 'postgresql://fallback@localhost/fallback' }),
    'postgresql://fallback@localhost/fallback',
  );
  assert.equal(marketDatabaseUrl('us-online', {}), undefined);
  assert.deepEqual(marketDatabaseUrlsFromEnv({ ...both, GPU_LEDGER_US_DATABASE_URL: '  ' }), {
    'us-online': undefined,
    'ru-moscow': 'postgresql://ru@localhost/ru',
    'tw-online': undefined,
    'kr-online': undefined,
    'jp-online': undefined,
  });
  assert.deepEqual(marketDatabaseUrlsFromEnv({ DATABASE_URL: 'postgresql://fallback@localhost/fallback' }), {
    'us-online': undefined,
    'ru-moscow': undefined,
    'tw-online': undefined,
    'kr-online': undefined,
    'jp-online': undefined,
  });
});

test('market guard accepts a Moscow ledger holding kns', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const clock = new SimulationClock('2026-12-21T09:00:00.000Z');
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(
          session,
          { profile: 'live', clock, config },
          { actor: 'test', reason: 'v2 Moscow guard fixture' },
        ),
    );
    assert.equal(opened.busy, false);
    const identity = await getLedgerIdentity(db);
    assert.equal(identity.provisionDigest, marketIdentity(marketFor('ru-moscow'), config.safetyPolicy));
    const sourceKeys = await db.selectFrom('source').select('key').orderBy('key').execute();
    assert.deepEqual(sourceKeys.map((row) => row.key), ['citilink', 'kns', 'regard']);
    await createInitialDatabaseProfileGuard(config).assertOperationalDatabase(db);
    await createInitialDatabaseProfileGuard({ marketKey: 'ru-moscow' }).assertOperationalDatabase(db);
  } finally {
    await closeDb(db);
    await target.stop();
  }
});
