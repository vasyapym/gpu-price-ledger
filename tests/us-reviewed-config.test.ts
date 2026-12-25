import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildReviewedConfigFromRaw,
  canonicalJson,
  createReviewedAdapter,
  loadReviewedConfig,
  REVIEWED_ADAPTER_BUILDS,
  REVIEWED_PINS,
  REVIEWED_SAFETY_POLICY,
  resolveReviewedMarketKey,
  readDeploymentCatalog,
  reviewedAdapterBuildForSource,
  reviewedCurrencyForMarket,
  reviewedDescriptorForMarket,
  reviewedRegionForEvidence,
  US_ADAPTER_BUILDS,
  US_REVIEWED_PINS,
  US_REQUEST_CONTEXT,
  US_SELLER_KEYS,
} from '../src/domain/reviewed-config.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { US_SOURCE_KEYS, usRoute, type UsSourceKey } from './helpers/us-fixtures.ts';
import { createLiveAcquisition } from '../src/domain/native-acquisition.ts';
import { sourceDefinition } from '../src/sources/registry.ts';

test('RF golden descriptor regression preserves every reviewed digest, normalized input and adapter version', async () => {
  const config = await loadReviewedConfig();
  assert.equal(config.marketKey, 'ru-moscow');
  assert.equal(config.currency, 'RUB');
  assert.equal(config.catalogDigest, '42c989e4ffe1b9bed6fd64122c26b280b16a97ae3055a2258d96c73e295b8378');
  assert.equal(config.semanticConfigDigest, '0e0a55ba4bf9ffb64baaac6ec7fa10e2442985439a9d372618538fb0ceb06ce7');
  assert.equal(config.provisionDigest, '227b75fa58608c9e09fc638120159e130645c990c8cc5cc5cf4d95211322e932');
  assert.deepEqual(config.pins, REVIEWED_PINS);
  assert.deepEqual(config.market, {
    key: 'ru-moscow',
    country: 'RU',
    region: 'Москва',
    displayName: 'Москва',
    tz: 'Europe/Moscow',
  });
  assert.deepEqual(Object.keys(config.sources), ['regard', 'citilink']);
  assert.equal(canonicalJson(config.safetyPolicy), canonicalJson(REVIEWED_SAFETY_POLICY));
  assert.equal(config.rulesVersion, '2');
  assert.equal(config.catalogVersion, '1');
  assert.deepEqual(config.adapterBuilds, REVIEWED_ADAPTER_BUILDS);
  assert.deepEqual(config.adapterBuilds, { regard: 'regard@2.0.0', citilink: 'citilink@2.0.0' });

  const regard = config.boundary('regard');
  const citilink = config.boundary('citilink');
  assert.equal(regard.boundaryDigest, '1a3b696d5259ee8752ca14cb3f666ade86d4b0fb4511f29570482bddfb89501a');
  assert.equal(citilink.boundaryDigest, '861cdbde91dc63e839d422d80890b97c0c08320bab7f1f839b7360d6caa922cc');
  assert.equal(regard.boundary.contextDigest, '9e8995173778592bf3ede1e1a94616634d3a7a89f2c09883a8dd0a0e75aefe4a');
  assert.equal(regard.boundary.comparisonDigest, '14a48871b9ccf380817cbafba25ba41c4ca9e14ee30f3ef9eb1b7f88ad3576d6');
  assert.equal(regard.boundary.acquisitionContractDigest, 'd6f00929169da3790c3d4e430ce54a1e75f00b390ec969a03ce4f8f8d29177fd');
  assert.equal(regard.boundary.interpretationContractDigest, 'f2ff8f8a432d8ad4dd21db9980a0ec400d21bbb2cc8139faa04cb4ff9dcd6137');
  assert.equal(citilink.boundary.contextDigest, '130a775694fed1433d813f99e0ca245969a59b5824db482b9fcb0d7f7ef7ab3c');
  assert.equal(citilink.boundary.comparisonDigest, '203a6a883a19d5c0d04d861bd757e908128ddede52785ff702d91bdb52717f77');
  assert.equal(citilink.boundary.acquisitionContractDigest, '6597c14ad0db3a54889a2a210e396d40e9035d65c0235227f1595625a4cc90d4');
  assert.equal(citilink.boundary.interpretationContractDigest, 'abb1f1cd8166b4613d9ab2fedd12e6284d7419a950a02e6943a8f008237f4e65');

  assert.equal(regard.boundary.adapterBuild, 'regard@2.0.0');
  assert.equal(citilink.boundary.adapterBuild, 'citilink@2.0.0');
  assert.equal(regard.boundary.rulesVersion, '2');
  assert.equal(regard.boundary.catalogVersion, '1');
  assert.equal(regard.boundary.policy.version, 1);
  assert.equal(regard.boundary.policy.rights, 'Owner policy ADR 0003: public-page parsing approved for this project');
  assert.equal(regard.boundary.policy.trustClass, 'B');
  assert.equal(regard.boundary.scope.country, 'RU');
  assert.equal(regard.boundary.scope.region, 'Москва');
  assert.equal(regard.boundary.scope.locale, 'ru-RU');
  assert.equal(regard.boundary.scope.timezone, 'Europe/Moscow');
  assert.deepEqual(
    regard.boundary.expectedRequests.map((request) => [
      request.key,
      request.productId,
      request.url,
      request.mpn,
      request.boardSlug,
      request.configSlug,
      request.sellerKey,
      request.requestContextId,
      request.origin,
    ]),
    config.sources.regard!.items.map((item) => [
      item.key,
      item.productId,
      item.url,
      item.mpn,
      item.boardSlug,
      item.configSlug,
      'regard',
      'regard-moscow-v1',
      'https://www.regard.ru',
    ]),
  );
  assert.deepEqual(
    citilink.boundary.expectedRequests.map((request) => [request.key, request.requestContextId, request.sellerKey]),
    config.sources.citilink!.items.map((item) => [item.key, 'citilink-msk_cl-v1', 'citilink']),
  );
  assert.deepEqual(Object.keys(config.sources.regard!.items[0]!), [
    'key',
    'productId',
    'mpn',
    'url',
    'origin',
    'boardSlug',
    'configSlug',
  ]);
  assert.equal(createReviewedAdapter('regard@2.0.0').key, 'regard');
  assert.equal(createReviewedAdapter('regard@2.0.0').version, '2.0.0');
  assert.equal(createReviewedAdapter('citilink@2.0.0').key, 'citilink');
  assert.equal(createReviewedAdapter('citilink@2.0.0').version, '2.0.0');
  assert.equal(reviewedAdapterBuildForSource('regard'), 'regard@2.0.0');
  assert.equal(reviewedAdapterBuildForSource('citilink'), 'citilink@2.0.0');
});

test('US descriptor validates approved catalog, routes, per-source subsets, recipes, adapters and authoritative reviewed pins', async () => {
  const config = await loadReviewedConfig({ marketKey: 'us-online' });
  assert.equal(config.marketKey, 'us-online');
  assert.equal(config.currency, 'USD');
  assert.equal(config.locale, 'en-US');
  assert.equal(config.channel, 'web');
  assert.equal(config.watchlistVersion, 'us-1');
  assert.equal(config.rulesVersion, 'us-1');
  assert.equal(config.catalogVersion, 'us-1');
  assert.deepEqual(config.market, {
    key: 'us-online',
    country: 'US',
    region: null,
    displayName: 'United States',
    tz: 'America/New_York',
  });
  // Authoritative four-source reviewed pins; unchanged by the post-binding ratification.
  assert.deepEqual(config.descriptor.pins, US_REVIEWED_PINS);
  assert.equal(config.catalogDigest, US_REVIEWED_PINS.catalogDigest);
  assert.equal(config.semanticConfigDigest, US_REVIEWED_PINS.semanticConfigDigest);
  assert.equal(config.provisionDigest, US_REVIEWED_PINS.provisionDigest);
  for (const sourceKey of US_SOURCE_KEYS) {
    assert.equal(config.boundary(sourceKey).boundaryDigest, US_REVIEWED_PINS.boundaryDigests[sourceKey]);
  }

  assert.deepEqual(
    config.catalog.families.map((row) => [row.slug, row.vendor, row.model]),
    [
      ['nvidia-geforce-rtx-5060', 'NVIDIA', 'GeForce RTX 5060'],
      ['nvidia-geforce-rtx-5060-ti', 'NVIDIA', 'GeForce RTX 5060 Ti'],
    ],
  );
  assert.deepEqual(
    config.catalog.configs.map((row) => [row.slug, row.familySlug, row.vramMiB, row.memoryType, row.form]),
    [
      ['rtx-5060-8gb-gddr7-desktop', 'nvidia-geforce-rtx-5060', 8192, 'GDDR7', 'desktop'],
      ['rtx-5060-ti-16gb-gddr7-desktop', 'nvidia-geforce-rtx-5060-ti', 16384, 'GDDR7', 'desktop'],
    ],
  );
  assert.deepEqual(
    config.catalog.boards.map((row) => [
      row.slug,
      row.configSlug,
      row.brand,
      row.variant,
      row.revision,
      row.identifiers.map((id) => [id.kind, id.namespace, id.value]),
    ]),
    [
      [
        'pny-rtx-5060-8gb-oc-dual-fan',
        'rtx-5060-8gb-gddr7-desktop',
        'PNY',
        'OC Dual Fan',
        '',
        [['mpn', 'global', 'VCG50608DFXPB1-O']],
      ],
      [
        'asus-prime-rtx-5060-8gb-oc',
        'rtx-5060-8gb-gddr7-desktop',
        'ASUS',
        'PRIME OC Edition',
        '',
        [
          ['mpn', 'global', 'PRIME-RTX5060-O8G'],
          ['sku', 'asus-us-part-number', '90YV0N10-MVAA00'],
        ],
      ],
      [
        'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
        'rtx-5060-ti-16gb-gddr7-desktop',
        'MSI',
        'VENTUS 2X OC BLACK PLUS',
        '',
        [
          ['mpn', 'global', 'G506T-16V2CBP'],
          ['gtin', 'upc-a', '824142445044'],
        ],
      ],
    ],
  );

  assert.deepEqual(Object.keys(config.sources), [...US_SOURCE_KEYS]);
  const expectedStoreNames: Record<UsSourceKey, string> = {
    beachaudio: 'Beach Audio',
    hssl: 'HSSL Technologies',
    staples: 'Staples',
    'asus-eshop-us': 'ASUS eShop USA',
  };
  for (const sourceKey of US_SOURCE_KEYS) {
    const source = config.sources[sourceKey]!;
    const route = usRoute(sourceKey);
    assert.equal(source.storeName, expectedStoreNames[sourceKey]);
    assert.equal(source.homepage, sourceDefinition(sourceKey).homepage);
    assert.equal(source.sellerKey, US_SELLER_KEYS[sourceKey]);
    assert.equal(source.locale, 'en-US');
    assert.equal(source.channel, 'web');
    assert.equal(source.region, null);
    assert.equal(source.policyVersion, 1);
    assert.equal(source.trustClass, 'B');
    assert.equal(source.boundaryVersion, 1);
    assert.equal(source.enabled, true);
    assert.equal(source.assortment, sourceDefinition(sourceKey).assortment);
    assert.equal(source.assortment, `watchlist:${route.configSlug}`);
    assert.equal(source.requestContextId, `${sourceKey}-us-online-v1`);
    assert.deepEqual(source.items, [
      {
        key: `product:${route.productId}`,
        productId: route.productId,
        mpn: route.mpn,
        url: route.url,
        origin: route.origin,
        boardSlug: route.boardSlug,
        configSlug: route.configSlug,
      },
    ]);
    const { boundary, boundaryDigest } = config.boundary(sourceKey);
    assert.match(boundaryDigest, /^[0-9a-f]{64}$/);
    assert.equal(boundary.marketKey, 'us-online');
    assert.equal(boundary.sourceHomepage, sourceDefinition(sourceKey).homepage);
    assert.equal(boundary.adapterBuild, `${sourceKey}@1.0.0`);
    assert.equal(boundary.rulesVersion, 'us-1');
    assert.equal(boundary.catalogVersion, 'us-1');
    assert.equal(boundary.scope.country, 'US');
    assert.equal(boundary.scope.region, null);
    assert.equal(boundary.scope.locale, 'en-US');
    assert.equal(boundary.scope.timezone, 'America/New_York');
    assert.equal(boundary.policy.version, 1);
    assert.equal(boundary.policy.trustClass, 'B');
    assert.deepEqual(boundary.expectedRequests, [
      {
        key: `product:${route.productId}`,
        url: route.url,
        purpose: 'product',
        origin: route.origin,
        productId: route.productId,
        mpn: route.mpn,
        boardSlug: route.boardSlug,
        configSlug: route.configSlug,
        sellerKey: sourceKey,
        requestContextId: `${sourceKey}-us-online-v1`,
      },
    ]);
    assert.deepEqual(US_REQUEST_CONTEXT[sourceKey], {
      id: `${sourceKey}-us-online-v1`,
      sourceKey,
      headers: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    assert.equal(US_ADAPTER_BUILDS[sourceKey], `${sourceKey}@1.0.0`);
    assert.equal(config.adapterBuilds[sourceKey], `${sourceKey}@1.0.0`);
    assert.equal(reviewedAdapterBuildForSource(sourceKey), `${sourceKey}@1.0.0`);
    const adapter = createReviewedAdapter(`${sourceKey}@1.0.0`);
    assert.equal(adapter.key, sourceKey);
    assert.equal(adapter.version, '1.0.0');
    assert.ok(adapter.decodeRequired);
  }
  // HSSL text ID remains a string in required requests and item keys.
  assert.equal(config.boundary('hssl').boundary.expectedRequests[0]!.productId, 'HS-MSI-G506T-16V2CBP');
  assert.equal(config.boundary('hssl').boundary.expectedRequests[0]!.key, 'product:HS-MSI-G506T-16V2CBP');
  assert.equal(config.sources.hssl!.items[0]!.key, 'product:HS-MSI-G506T-16V2CBP');
  assert.notEqual(
    config.boundary('staples').boundary.comparisonDigest,
    config.boundary('asus-eshop-us').boundary.comparisonDigest,
  );

  assert.equal(reviewedCurrencyForMarket('us-online'), 'USD');
  assert.equal(reviewedCurrencyForMarket('ru-moscow'), 'RUB');
  assert.equal(reviewedCurrencyForMarket('other'), null);
  assert.deepEqual(reviewedRegionForEvidence('us-online', 'US-online', { regionStatus: 'verified' }, null), {
    ok: true,
    region: null,
  });
  assert.equal(reviewedRegionForEvidence('us-online', '', { regionStatus: 'verified' }, null).ok, false);
  assert.equal(reviewedRegionForEvidence('us-online', 'US-online', { regionStatus: 'verified' }, 'Москва').ok, true);
  assert.equal(reviewedRegionForEvidence('ru-moscow', 'Москва', {}, 'Москва').ok, true);
  assert.equal(reviewedRegionForEvidence('ru-moscow', 'Санкт-Петербург', {}, 'Москва').ok, false);
  assert.equal(resolveReviewedMarketKey(undefined), 'ru-moscow');
  assert.equal(resolveReviewedMarketKey(''), 'ru-moscow');
  assert.equal(resolveReviewedMarketKey('us-online'), 'us-online');
  assert.throws(() => resolveReviewedMarketKey('us'), /CONFIG_DRIFT/);
  assert.throws(() => reviewedDescriptorForMarket('unknown'), /CONFIG_DRIFT/);
  assert.throws(() => createReviewedAdapter('unknown@1.0.0'), /CONFIG_DRIFT/);
});

test('US descriptor rejects swapped routes, missing or extra products, duplicate identifiers, drift and wrong market fields', async () => {
  const watchlist = JSON.parse(await readFile(path.resolve('fixtures/watchlist-us-v1.json'), 'utf8')) as Record<string, any>;
  const catalog = (await readDeploymentCatalog(reviewedDescriptorForMarket('us-online'))) as unknown as Record<string, any>;
  const build = (w: unknown, c: unknown) =>
    buildReviewedConfigFromRaw(w, c, { marketKey: 'us-online' });
  await loadReviewedConfig({ marketKey: 'us-online' });

  // Swap two superficially plausible product paths/IDs on the same origin / across routes.
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.staples.items[0].url =
      'https://www.staples.com/pny-geforce-rtx-5060-gddr7-gen-5-nvidia-geforce-pci-express-5-0-8gb-gaming-graphics-card-28-mhz-black-vcg50608dfxpb1-o/product_24645448';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.beachaudio.items[0].productId = '21290717';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.hssl.items[0].mpn = 'G506T-16V2CBQ';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  // Omitted declared product and extra unreviewed product.
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.beachaudio.items = [];
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT|Too small/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.beachaudio.items.push({ ...mutated.sources.beachaudio.items[0], productId: '21290717', url: 'https://www.beachaudio.com/other/' });
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  // Duplicate source identity within a source.
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.beachaudio.items.push({ ...mutated.sources.beachaudio.items[0] });
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT|duplicate/);
  }
  // Duplicate catalog MPN and duplicate auxiliary identifier.
  {
    const mutated = structuredClone(catalog);
    mutated.boards[1].identifiers[0].value = 'VCG50608DFXPB1-O';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT|duplicate/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[1].identifiers.push({ kind: 'gtin', namespace: 'upc-a', value: '824142445044' });
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT|duplicate/);
  }
  // Extra unreferenced board and orphan configuration/family.
  {
    const mutated = structuredClone(catalog);
    mutated.boards.push({
      ...structuredClone(mutated.boards[0]),
      slug: 'extra-unreferenced-board',
      identifiers: [{ kind: 'mpn', namespace: 'global', value: 'EXTRA-MPN' }],
    });
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.configs.push({
      slug: 'extra-config',
      familySlug: 'nvidia-geforce-rtx-5060',
      vramMiB: 8192,
      memoryType: 'GDDR6',
      form: 'desktop',
    });
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  // Wrong configuration mapping / board identity / identifiers / pin drift.
  {
    const mutated = structuredClone(catalog);
    mutated.boards[0].configSlug = 'rtx-5060-ti-16gb-gddr7-desktop';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[1].identifiers[1].value = '90YV0N10-MVAA01';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(catalog);
    mutated.boards[2].variant = 'VENTUS 2X OC';
    assert.throws(() => build(watchlist, mutated), /CONFIG_DRIFT/);
  }
  // Wrong header, locale, region, source set, market, watchlist semantics.
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.staples.requestHeaders['Accept-Language'] = 'en;q=0.9';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.staples.locale = 'en';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.staples.region = 'United States';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.quill = { ...mutated.sources.staples, sourceKey: 'quill' };
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.market.country = 'CA';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.market.region = 'New York';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  {
    const mutated = structuredClone(watchlist);
    mutated.sources.beachaudio.storeName = 'Beach Audio UK';
    assert.throws(() => build(mutated, catalog), /CONFIG_DRIFT/);
  }
  // RF default selector cannot be silently used for the US fixture pair without selecting the descriptor.
  assert.throws(() => buildReviewedConfigFromRaw(watchlist, catalog, { marketKey: 'ru-moscow' }), /CONFIG_DRIFT/);
});

test('US live acquisition transmits exact reviewed routes and en-US headers cookieless', async () => {
  const config = await loadMarketConfig('us-online');
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }) as typeof fetch;
  const acquisition = createLiveAcquisition(config, fakeFetch);
  const controller = new AbortController();
  for (const sourceKey of US_SOURCE_KEYS) {
    const { boundary } = config.boundary(sourceKey);
    for (const request of boundary.expectedRequests) {
      const result = await acquisition.dispatch({
        request,
        contextId: request.requestContextId,
        ordinal: 1,
        timeoutMs: 20000,
        maxBytes: 4_194_304,
        signal: controller.signal,
      });
      assert.equal(result.kind, 'response');
    }
  }
  assert.equal(seen.length, 4);
  for (const [index, call] of seen.entries()) {
    const sourceKey = US_SOURCE_KEYS[index]!;
    const route = usRoute(sourceKey);
    const init = call.init;
    const headers = init.headers as Record<string, string>;
    assert.equal(call.url, route.url);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(headers.Accept, 'text/html');
    assert.equal(headers['Accept-Encoding'], 'identity');
    assert.equal(headers['Accept-Language'], 'en-US,en;q=0.9');
    assert.equal(headers.Cookie, undefined);
    assert.equal(headers.Authorization, undefined);
    assert.match(headers['User-Agent'] ?? '', /gpu-price-ledger/);
  }
  const boundary = config.boundary('beachaudio').boundary;
  const forged = { ...boundary.expectedRequests[0]!, url: 'https://www.beachaudio.com/forged/' };
  await assert.rejects(() =>
    acquisition.dispatch({
      request: forged,
      contextId: forged.requestContextId,
      ordinal: 1,
      timeoutMs: 20000,
      maxBytes: 4_194_304,
      signal: controller.signal,
    }),
  );
  assert.equal(seen.length, 4);
});
