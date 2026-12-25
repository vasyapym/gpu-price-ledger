import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ACTIVE_MARKET_CONTRIBUTORS,
  buildReviewedConfigFromRaw,
  createReviewedAdapter,
  isPublicContributingDeployment,
  KNS_ADAPTER_BUILDS,
  KNS_REQUEST_CONTEXT,
  loadReviewedConfig,
  PUBLIC_CONTRIBUTING_DEPLOYMENTS,
  readDeploymentCatalog,
  resolveReviewedDeploymentSelector,
  REVIEWED_DEPLOYMENT_KEYS,
  reviewedDescriptorForDeployment,
  reviewedDescriptorForMarket,
  reviewedAdapterBuildForSource,
  reviewedRegionForDeployment,
  RU_R5_REVIEWED_PINS,
} from '../src/domain/reviewed-config.ts';
import { loadMarketConfig, marketIdentity } from '../src/domain/market-config.ts';
import { marketFor } from '../src/markets.ts';
import { DailyError } from '../src/domain/errors.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';
import { originFor } from '../src/sources/registry.ts';
import { REVIEWED_REQUEST, REVIEWED_SCOPE } from '../src/sources/kns/request.ts';
import { buildLiveRequestMap, createLiveAcquisition } from '../src/domain/native-acquisition.ts';
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import {
  createInitialDatabaseProfileGuard,
  getLedgerIdentity,
} from '../src/domain/profile-guard.ts';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { SimulationClock } from '../src/domain/daily-simulation.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

test('ru-moscow-r5 supplemental descriptor validates exact one-board literals and derived pins', async () => {
  const config = await loadReviewedConfig({ marketKey: 'ru-moscow', deploymentKey: 'ru-moscow-r5' });
  assert.equal(config.marketKey, 'ru-moscow');
  assert.equal(config.deploymentKey, 'ru-moscow-r5');
  assert.equal(config.descriptor.deploymentKey, 'ru-moscow-r5');
  assert.equal(config.descriptor.role, 'supplement');
  assert.equal(config.currency, 'RUB');
  assert.equal(config.locale, 'ru-RU');
  assert.equal(config.channel, 'web');
  assert.equal(config.watchlistVersion, 'ru-r5');
  assert.equal(config.rulesVersion, 'ru-r5');
  assert.equal(config.catalogVersion, 'ru-r5');
  assert.deepEqual(config.market, {
    key: 'ru-moscow',
    country: 'RU',
    region: 'Москва',
    displayName: 'Москва',
    tz: 'Europe/Moscow',
  });
  assert.deepEqual(config.descriptor.pins, RU_R5_REVIEWED_PINS);
  assert.equal(config.catalogDigest, '77ac392f4124773dea93c831e7954368b38c5f2017df8b3b9e50e044e9f8f28d');
  assert.equal(config.semanticConfigDigest, '316120f43b6c790f376f0702fc8839d9f18cd8b61d41c217d823a7ace135e994');
  assert.equal(config.boundary('kns').boundaryDigest, '4fd01a5d513a61e14aae1f7892887b863a48bdb07a9f80ea5678708c377b0745');
  assert.equal(config.provisionDigest, 'd818d0c077f616157f3965196779448b0aac1871cd9f4b376c16a69312f48619');
  assert.deepEqual(config.adapterBuilds, KNS_ADAPTER_BUILDS);
  assert.deepEqual(Object.keys(config.sources), ['kns']);
  const source = config.sources.kns!;
  assert.equal(source.sourceKey, 'kns');
  assert.equal(source.storeName, 'KNS');
  assert.equal(source.homepage, 'https://www.kns.ru/');
  assert.equal(source.sellerKey, 'kns');
  assert.equal(source.locale, 'ru-RU');
  assert.equal(source.channel, 'web');
  assert.equal(source.assortment, 'watchlist:rtx-5060-ti-16gb');
  assert.equal(source.region, 'Москва');
  assert.equal(source.policyVersion, 1);
  assert.equal(source.trustClass, 'B');
  assert.equal(source.boundaryVersion, 1);
  assert.equal(source.requestContextId, 'kns-ru-moscow-v1');
  assert.deepEqual(source.items, [
    {
      key: 'product:758716',
      productId: '758716',
      mpn: 'DUAL-RTX5060TI-O16G',
      url: REVIEWED_REQUEST.url,
      origin: 'https://www.kns.ru',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
    },
  ]);
  assert.deepEqual(
    config.catalog.families.map((row) => [row.slug, row.vendor, row.model]),
    [['nvidia-geforce-rtx-5060-ti', 'NVIDIA', 'GeForce RTX 5060 Ti']],
  );
  assert.deepEqual(
    config.catalog.configs.map((row) => [row.slug, row.familySlug, row.vramMiB, row.memoryType, row.form]),
    [['rtx-5060-ti-16gb-gddr7-desktop', 'nvidia-geforce-rtx-5060-ti', 16384, 'GDDR7', 'desktop']],
  );
  assert.deepEqual(
    config.catalog.boards.map((row) => [row.slug, row.configSlug, row.brand, row.variant, row.revision, row.identifiers]),
    [
      [
        'asus-dual-rtx5060ti-o16g',
        'rtx-5060-ti-16gb-gddr7-desktop',
        'ASUS',
        'Dual OC 16GB',
        '',
        [{ kind: 'mpn', namespace: 'global', value: 'DUAL-RTX5060TI-O16G' }],
      ],
    ],
  );

  const { boundary, boundaryDigest } = config.boundary('kns');
  assert.equal(boundary.marketKey, 'ru-moscow');
  assert.equal(boundary.scope.sourceKey, 'kns');
  assert.equal(boundary.scope.country, 'RU');
  assert.equal(boundary.scope.region, 'Москва');
  assert.equal(boundary.scope.locale, 'ru-RU');
  assert.equal(boundary.scope.channel, 'web');
  assert.equal(boundary.scope.assortment, 'watchlist:rtx-5060-ti-16gb');
  assert.equal(boundary.scope.boundaryVersion, 1);
  assert.equal(boundary.scope.timezone, 'Europe/Moscow');
  assert.equal(boundary.sourceHomepage, 'https://www.kns.ru/');
  assert.equal(boundary.adapterBuild, 'kns@1.0.0');
  assert.equal(boundary.rulesVersion, 'ru-r5');
  assert.equal(boundary.catalogVersion, 'ru-r5');
  assert.equal(boundary.policy.version, 1);
  assert.equal(boundary.policy.safety.version, 'daily-safety-v2');
  assert.equal(boundary.contextDigest, '670b645b231e68cd881d5268f8b121ff9661d6f955c385be8880c25e9175e2b8');
  assert.equal(boundary.comparisonDigest, 'a19052c7236e0a60353058066fcce738ff4a69377014e16ce983d7cd6db70214');
  assert.equal(boundary.acquisitionContractDigest, 'ef2100b39f87d3a9743f08a437689680e4a384145ca86b47cc8ab9dfb0817bd0');
  assert.equal(boundary.interpretationContractDigest, '64600688286073daf16c1db019868522ae96d4c8308f87c94d85798d70a41044');
  assert.deepEqual(boundary.expectedRequests, [
    {
      key: 'product:758716',
      url: REVIEWED_REQUEST.url,
      purpose: 'product',
      origin: 'https://www.kns.ru',
      productId: '758716',
      mpn: 'DUAL-RTX5060TI-O16G',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      sellerKey: 'kns',
      requestContextId: 'kns-ru-moscow-v1',
    },
  ]);
  assert.equal(boundaryDigest, RU_R5_REVIEWED_PINS.boundaryDigests.kns);
  assert.deepEqual(KNS_REQUEST_CONTEXT, {
    kns: { id: 'kns-ru-moscow-v1', sourceKey: 'kns', headers: {} },
  });
  assert.equal(reviewedAdapterBuildForSource('kns'), 'kns@1.0.0');
  const adapter = createReviewedAdapter('kns@1.0.0');
  assert.equal(adapter.key, 'kns');
  assert.equal(adapter.version, '1.0.0');
  assert.ok(adapter.decodeRequired);

  // Original RF/US fixtures, pins and public contributor set remain untouched.
  const rf = await loadReviewedConfig();
  const us = await loadReviewedConfig({ marketKey: 'us-online' });
  assert.equal(rf.catalogDigest, '42c989e4ffe1b9bed6fd64122c26b280b16a97ae3055a2258d96c73e295b8378');
  assert.equal(rf.provisionDigest, '227b75fa58608c9e09fc638120159e130645c990c8cc5cc5cf4d95211322e932');
  assert.deepEqual(Object.keys(rf.sources), ['regard', 'citilink']);
  assert.equal(us.catalogDigest, 'e7f5c48f61ca49c993f70bdd13a5cd38ba29070b343a9cd090394faa2699e9f6');
  assert.deepEqual(Object.keys(us.sources), ['beachaudio', 'hssl', 'staples', 'asus-eshop-us']);
  assert.ok(!(REVIEWED_DEPLOYMENT_KEYS as readonly string[]).includes('us-online-r5'));
  assert.deepEqual(PUBLIC_CONTRIBUTING_DEPLOYMENTS, ['us-online', 'ru-moscow']);
  assert.deepEqual(ACTIVE_MARKET_CONTRIBUTORS, {
    'ru-moscow': ['ru-moscow'],
    'us-online': ['us-online'],
  });
  assert.equal(isPublicContributingDeployment('ru-moscow-r5'), false);
  await assert.rejects(
    () => readFile(path.resolve('fixtures/watchlist-us-r5.json'), 'utf8'),
    /ENOENT/,
  );
  await assert.rejects(
    () => readFile(path.resolve('fixtures/catalog/watchlist-us-r5.json'), 'utf8'),
    /ENOENT/,
  );
});

test('ru-r5 catalog selection is an exact standalone part of the Moscow selection', async () => {
  const original = (await readDeploymentCatalog(reviewedDescriptorForMarket('ru-moscow'))) as unknown as {
    families: Array<Record<string, unknown>>;
    configs: Array<Record<string, unknown>>;
    boards: Array<Record<string, unknown>>;
  };
  const supplement = (await readDeploymentCatalog(reviewedDescriptorForDeployment('ru-moscow-r5'))) as unknown as {
    version: string;
    families: Array<Record<string, unknown>>;
    configs: Array<Record<string, unknown>>;
    boards: Array<Record<string, unknown>>;
  };
  const board = original.boards.find((row) => row.slug === 'asus-dual-rtx5060ti-o16g')!;
  const config = original.configs.find((row) => row.slug === board.configSlug)!;
  const family = original.families.find((row) => row.slug === config.familySlug)!;
  assert.deepEqual(supplement, {
    version: 'ru-r5',
    families: [family],
    configs: [config],
    boards: [board],
  });
  const watchlist = JSON.parse(await readFile(path.resolve('fixtures/watchlist-ru-r5.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(watchlist, {
    version: 'ru-r5',
    market: {
      key: 'ru-moscow',
      country: 'RU',
      region: 'Москва',
      displayName: 'Москва',
      tz: 'Europe/Moscow',
    },
    sources: {
      kns: {
        sourceKey: 'kns',
        storeName: 'KNS',
        homepage: 'https://www.kns.ru/',
        enabled: true,
        policyVersion: 1,
        rights: 'Owner policy ADR 0003: public-page parsing approved for this project',
        trustClass: 'B',
        locale: 'ru-RU',
        channel: 'web',
        assortment: 'watchlist:rtx-5060-ti-16gb',
        boundaryVersion: 1,
        region: 'Москва',
        items: [
          {
            mpn: 'DUAL-RTX5060TI-O16G',
            productId: '758716',
            url: REVIEWED_REQUEST.url,
          },
        ],
      },
    },
  });
});

test('ru-moscow-r5 descriptor rejects fixture drift, extra identities and mismatched selectors', async () => {
  const watchlist = JSON.parse(await readFile(path.resolve('fixtures/watchlist-ru-r5.json'), 'utf8')) as Record<string, any>;
  const catalog = (await readDeploymentCatalog(reviewedDescriptorForDeployment('ru-moscow-r5'))) as unknown as Record<string, any>;
  const build = (w: unknown, c: unknown, deploymentKey = 'ru-moscow-r5') =>
    buildReviewedConfigFromRaw(w, c, { marketKey: 'ru-moscow', deploymentKey });

  // Explicit deployment is required for the ru-r5 pair; original descriptor rejects it.
  assert.throws(() => buildReviewedConfigFromRaw(watchlist, catalog), /CONFIG_DRIFT/);
  assert.throws(
    () => buildReviewedConfigFromRaw(watchlist, catalog, { marketKey: 'ru-moscow', deploymentKey: 'ru-moscow' }),
    /CONFIG_DRIFT/,
  );
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.items[0].url = 'https://www.kns.ru/product/758716/';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.items[0].productId = '758717';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.items[0].mpn = 'DUAL-RTX5060TI-O16G-WHITE';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.items.push({ ...mutated.sources.kns.items[0], productId: '758717' });
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.requestHeaders = { Cookie: '_space=msk_cl' };
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.assortment = 'watchlist:rtx-3060-12gb';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.sourceKey = 'other';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.kns.storeName = 'KNS Marketplace';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.market.region = 'Санкт-Петербург';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards.push({ ...structuredClone(mutated.boards[0]), slug: 'extra-board', identifiers: [{ kind: 'mpn', namespace: 'global', value: 'EXTRA' }] });
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[0].identifiers.push({ kind: 'mpn', namespace: 'global', value: '90YV0MH0-M0NA00' });
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[0].identifiers[0].value = 'DUAL-RTX5060TI-O16G-WHITE';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[0].configSlug = 'rtx-5060-ti-16gb-gddr7-desktop';
    mutated.configs[0].familySlug = 'nvidia-geforce-rtx-5060-ti';
    mutated.boards[0].revision = '2';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
});

test('closed deployment selector defaults to original, admits matching supplement and rejects mismatch', () => {
  assert.deepEqual(
    [
      resolveReviewedDeploymentSelector({}).marketKey,
      resolveReviewedDeploymentSelector({}).deploymentKey,
    ],
    ['ru-moscow', 'ru-moscow'],
  );
  assert.equal(resolveReviewedDeploymentSelector({ market: '' }).deploymentKey, 'ru-moscow');
  assert.equal(resolveReviewedDeploymentSelector({ market: 'us-online' }).deploymentKey, 'us-online');
  assert.equal(
    resolveReviewedDeploymentSelector({ market: 'ru-moscow', deployment: 'ru-moscow' }).deploymentKey,
    'ru-moscow',
  );
  assert.equal(
    resolveReviewedDeploymentSelector({ market: 'ru-moscow', deployment: 'ru-moscow-r5' }).deploymentKey,
    'ru-moscow-r5',
  );
  assert.equal(
    resolveReviewedDeploymentSelector({ deployment: 'ru-moscow-r5' }).deploymentKey,
    'ru-moscow-r5',
  );
  assert.throws(() => resolveReviewedDeploymentSelector({ market: 'us-online', deployment: 'ru-moscow-r5' }), /CONFIG_DRIFT/);
  assert.throws(() => resolveReviewedDeploymentSelector({ market: 'ru-moscow', deployment: 'us-online' }), /CONFIG_DRIFT/);
  assert.throws(() => resolveReviewedDeploymentSelector({ market: 'us-online', deployment: 'us-online-r5' }), /CONFIG_DRIFT/);
  assert.throws(() => resolveReviewedDeploymentSelector({ deployment: 'unknown' }), /CONFIG_DRIFT/);
  assert.equal(reviewedDescriptorForDeployment('ru-moscow-r5').deploymentKey, 'ru-moscow-r5');
  assert.throws(() => reviewedDescriptorForDeployment('us-online-r5'), /CONFIG_DRIFT/);
});

test('KNS origin ownership, public link, region validator and live request map are closed', async () => {
  assert.equal(originFor('kns'), 'https://www.kns.ru');
  assert.equal(validatePublicProductUrl(REVIEWED_REQUEST.url, 'kns'), REVIEWED_REQUEST.url);
  assert.equal(validatePublicProductUrl(`${REVIEWED_REQUEST.url}?x=1`, 'kns'), null);
  assert.equal(validatePublicProductUrl('https://www.kns.ru/product/other/', 'kns'), null);
  assert.equal(validatePublicProductUrl(REVIEWED_REQUEST.url, 'regard'), null);

  assert.deepEqual(reviewedRegionForDeployment('ru-moscow-r5', 'Москва', {}, 'Москва'), {
    ok: true,
    region: 'Москва',
  });
  assert.equal(reviewedRegionForDeployment('ru-moscow-r5', 'Москва', {}, 'Санкт-Петербург').ok, false);
  assert.deepEqual(
    reviewedRegionForDeployment(
      'ru-moscow-r5',
      '',
      { regionStatus: 'REGION_EVIDENCE_UNVERIFIED' },
      'Москва',
    ),
    { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' },
  );
  assert.deepEqual(
    reviewedRegionForDeployment('ru-moscow-r5', '', { regionStatus: 'REGION_MISMATCH' }, 'Москва'),
    { ok: false, code: 'REGION_MISMATCH' },
  );
  assert.deepEqual(reviewedRegionForDeployment('ru-moscow-r5', '', {}, 'Москва'), {
    ok: false,
    code: 'REGION_MISMATCH',
  });

  const config = await loadTestMarketConfig('ru-moscow', ['kns']);
  const requestMap = buildLiveRequestMap(config);
  assert.deepEqual([...requestMap.keys()], ['product:758716']);
  assert.equal(requestMap.get('product:758716')?.request.requestContextId, 'kns-ru-moscow-v1');
  assert.equal(requestMap.get('product:758716')?.request.sellerKey, 'kns');

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const acquisition = createLiveAcquisition(config, fakeFetch);
  const result = await acquisition.dispatch({
    request: REVIEWED_REQUEST,
    contextId: REVIEWED_REQUEST.requestContextId,
    ordinal: 1,
    timeoutMs: 20000,
    maxBytes: 4_194_304,
    signal: new AbortController().signal,
  });
  assert.equal(result.kind, 'response');
  assert.equal(seen[0]?.url, REVIEWED_REQUEST.url);
  assert.equal(seen[0]?.headers['Accept-Language'], 'ru-RU,ru;q=0.9');
  assert.equal(seen[0]?.headers.Cookie, undefined);
  const forged = { ...REVIEWED_REQUEST, url: `${REVIEWED_REQUEST.url}?x=1` };
  await assert.rejects(() =>
    acquisition.dispatch({
      request: forged,
      contextId: forged.requestContextId,
      ordinal: 1,
      timeoutMs: 20000,
      maxBytes: 4_194_304,
      signal: new AbortController().signal,
    }),
  );
});

test('v2 market guard refuses r5 deployment and accepts a Moscow ledger holding kns', async () => {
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
    assert.throws(
      () => createInitialDatabaseProfileGuard({ marketKey: 'ru-moscow', deploymentKey: 'ru-moscow-r5' }),
      (error: unknown) => error instanceof DailyError && error.code === 'V1_DEPLOYMENT',
    );
    assert.throws(
      () => createInitialDatabaseProfileGuard({ deploymentKey: 'ru-moscow-r5' }),
      (error: unknown) => error instanceof DailyError && error.code === 'V1_DEPLOYMENT',
    );
  } finally {
    await closeDb(db);
    await target.stop();
  }
});
