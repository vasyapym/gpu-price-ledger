import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ALL_REVIEWED_SOURCE_KEYS,
  buildReviewedConfigFromRaw,
  KNS_ADAPTER_BUILDS,
  KNS_REQUEST_CONTEXT,
  KNS_SELLER_KEYS,
  loadReviewedConfig,
  PUBLIC_CONTRIBUTING_DEPLOYMENTS,
  REVIEWED_ADAPTER_BUILDS,
  REVIEWED_REQUEST_CONTEXT,
  REVIEWED_SELLER_KEYS,
  reviewedDescriptorForDeployment,
  US_ADAPTER_BUILDS,
  US_REQUEST_CONTEXT,
  US_REQUEST_CONTEXT_HEADERS,
  US_SELLER_KEYS,
  type ReviewedDeploymentKey,
} from '../src/domain/reviewed-config.ts';
import { US_PRODUCT_ROUTES, US_SOURCE_KEYS } from '../src/domain/us-routes.ts';
import { KNS_ORIGIN, KNS_REQUIRED, KNS_SCOPE, KNS_URL } from '../src/domain/kns-routes.ts';
import { reviewedOriginForSourceKey } from '../src/domain/reviewed-origins.ts';
import { MARKETS, marketFor } from '../src/markets.ts';
import { sourceDefinition, SOURCES, originFor, adapterBuildFor, requestContextFor } from '../src/sources/registry.ts';
import type { RegionVerdict } from '../src/sources/region.ts';
import { StrictRegardDailyAdapter } from '../src/sources/regard/daily-adapter.ts';
import { StrictCitilinkDailyAdapter } from '../src/sources/citilink/daily-adapter.ts';
import { BeachAudioAdapter } from '../src/sources/beachaudio/adapter.ts';
import { HsslAdapter } from '../src/sources/hssl/adapter.ts';
import { StaplesAdapter } from '../src/sources/staples/adapter.ts';
import { AsusEshopUsAdapter } from '../src/sources/asus-eshop-us/adapter.ts';
import { StrictKnsDailyAdapter } from '../src/sources/kns/daily-adapter.ts';

const DEPLOYMENTS: readonly (readonly [ReviewedDeploymentKey, readonly string[]])[] = [
  ['ru-moscow', ['regard', 'citilink']],
  ['us-online', ['beachaudio', 'hssl', 'staples', 'asus-eshop-us']],
  ['ru-moscow-r5', ['kns']],
];

const H: Record<string, string> = { 'Accept-Language': 'en-US,en;q=0.9' };

const CONTEXT: Record<string, readonly [string, Record<string, string>]> = {
  regard: ['regard-moscow-v1', {}],
  citilink: ['citilink-msk_cl-v1', { Cookie: '_space=msk_cl' }],
  beachaudio: ['beachaudio-us-online-v1', H],
  hssl: ['hssl-us-online-v1', H],
  staples: ['staples-us-online-v1', H],
  'asus-eshop-us': ['asus-eshop-us-us-online-v1', H],
  kns: ['kns-ru-moscow-v1', {}],
};

const ORIGIN: Record<string, string> = {
  regard: 'https://www.regard.ru',
  citilink: 'https://www.citilink.ru',
  beachaudio: 'https://www.beachaudio.com',
  hssl: 'https://hssl.us',
  staples: 'https://www.staples.com',
  'asus-eshop-us': 'https://eshop.asus.com',
  kns: 'https://www.kns.ru',
};

const BUILD: Record<string, string> = {
  regard: 'regard@2.0.0',
  citilink: 'citilink@2.0.0',
  beachaudio: 'beachaudio@1.0.0',
  hssl: 'hssl@1.0.0',
  staples: 'staples@1.0.0',
  'asus-eshop-us': 'asus-eshop-us@1.0.0',
  kns: 'kns@1.0.0',
};

const CLASS: Record<string, new (version?: string) => object> = {
  regard: StrictRegardDailyAdapter,
  citilink: StrictCitilinkDailyAdapter,
  beachaudio: BeachAudioAdapter,
  hssl: HsslAdapter,
  staples: StaplesAdapter,
  'asus-eshop-us': AsusEshopUsAdapter,
  kns: StrictKnsDailyAdapter,
};

const EXPECTED_MARKET: Record<
  ReviewedDeploymentKey,
  {
    marketKey: string;
    currency: string;
    locale: string;
    channel: string;
    market: { key: string; country: string; region: string | null; displayName: string; tz: string };
  }
> = {
  'ru-moscow': {
    marketKey: 'ru-moscow',
    currency: 'RUB',
    locale: 'ru-RU',
    channel: 'web',
    market: { key: 'ru-moscow', country: 'RU', region: 'Москва', displayName: 'Москва', tz: 'Europe/Moscow' },
  },
  'us-online': {
    marketKey: 'us-online',
    currency: 'USD',
    locale: 'en-US',
    channel: 'web',
    market: {
      key: 'us-online',
      country: 'US',
      region: null,
      displayName: 'United States',
      tz: 'America/New_York',
    },
  },
  'ru-moscow-r5': {
    marketKey: 'ru-moscow',
    currency: 'RUB',
    locale: 'ru-RU',
    channel: 'web',
    market: { key: 'ru-moscow', country: 'RU', region: 'Москва', displayName: 'Москва', tz: 'Europe/Moscow' },
  },
};

test('v1 descriptor maps, adapters and market fields are unchanged', () => {
  for (const [dep, keys] of DEPLOYMENTS) {
    const d = reviewedDescriptorForDeployment(dep);
    assert.deepEqual(d.sourceKeys, [...keys]);
    const by = <V>(f: (key: string) => V): Record<string, V> =>
      Object.fromEntries(keys.map((key) => [key, f(key)]));
    for (const map of [d.origins, d.sellerKeys, d.requestContexts, d.adapterBuilds]) {
      assert.deepEqual(Object.keys(map), [...keys]);
    }
    assert.deepEqual(d.origins, by((key) => ORIGIN[key] ?? 'missing'));
    assert.deepEqual(d.sellerKeys, by((key) => key));
    assert.deepEqual(
      d.requestContexts,
      by((key) => ({ id: CONTEXT[key]?.[0], sourceKey: key, headers: CONTEXT[key]?.[1] })),
    );
    assert.deepEqual(d.adapterBuilds, by((key) => BUILD[key] ?? 'missing'));
    for (const key of ALL_REVIEWED_SOURCE_KEYS) {
      const build = BUILD[key]!;
      const adapter = d.createAdapter(build);
      if (keys.includes(key)) {
        assert.ok(adapter instanceof CLASS[key]!);
        assert.notEqual(adapter, d.createAdapter(build));
      } else {
        assert.equal(adapter, null);
      }
    }
    assert.deepEqual(
      { marketKey: d.marketKey, currency: d.currency, locale: d.locale, channel: d.channel, market: d.market },
      EXPECTED_MARKET[dep],
    );
  }

  assert.deepEqual(REVIEWED_SELLER_KEYS, { regard: 'regard', citilink: 'citilink' });
  assert.deepEqual(KNS_SELLER_KEYS, { kns: 'kns' });
  assert.deepEqual(US_SELLER_KEYS, {
    beachaudio: 'beachaudio',
    hssl: 'hssl',
    staples: 'staples',
    'asus-eshop-us': 'asus-eshop-us',
  });
  assert.deepEqual(REVIEWED_REQUEST_CONTEXT, {
    regard: { id: 'regard-moscow-v1', sourceKey: 'regard', headers: {} },
    citilink: { id: 'citilink-msk_cl-v1', sourceKey: 'citilink', headers: { Cookie: '_space=msk_cl' } },
  });
  assert.deepEqual(KNS_REQUEST_CONTEXT, {
    kns: { id: 'kns-ru-moscow-v1', sourceKey: 'kns', headers: {} },
  });
  assert.deepEqual(US_REQUEST_CONTEXT_HEADERS, H);
  assert.deepEqual(US_REQUEST_CONTEXT, {
    beachaudio: { id: 'beachaudio-us-online-v1', sourceKey: 'beachaudio', headers: H },
    hssl: { id: 'hssl-us-online-v1', sourceKey: 'hssl', headers: H },
    staples: { id: 'staples-us-online-v1', sourceKey: 'staples', headers: H },
    'asus-eshop-us': { id: 'asus-eshop-us-us-online-v1', sourceKey: 'asus-eshop-us', headers: H },
  });
  assert.deepEqual(REVIEWED_ADAPTER_BUILDS, { regard: 'regard@2.0.0', citilink: 'citilink@2.0.0' });
  assert.deepEqual(KNS_ADAPTER_BUILDS, { kns: 'kns@1.0.0' });
  assert.deepEqual(US_ADAPTER_BUILDS, {
    beachaudio: 'beachaudio@1.0.0',
    hssl: 'hssl@1.0.0',
    staples: 'staples@1.0.0',
    'asus-eshop-us': 'asus-eshop-us@1.0.0',
  });
});

const U = 'REGION_EVIDENCE_UNVERIFIED';
const X = 'REGION_MISMATCH';
const M = 'Москва';

const REGION: Record<ReviewedDeploymentKey, Array<[string, Record<string, string>, string | null, RegionVerdict | string]>> = {
  'ru-moscow': [
    [M, {}, M, { ok: true, region: M }],
    ['Тверь', { regionStatus: U }, M, U],
    ['Тверь', {}, M, X],
  ],
  'us-online': [
    ['US-online', { regionStatus: 'verified' }, null, { ok: true, region: null }],
    ['', {}, null, U],
    ['US-online', {}, null, U],
    ['CA', { regionStatus: 'other' }, null, U],
    ['CA', { regionStatus: 'verified' }, null, X],
  ],
  'ru-moscow-r5': [
    [M, {}, 'СПб', X],
    [M, { regionStatus: U }, M, U],
    [M, { regionStatus: 'verified' }, M, X],
    ['СПб', {}, M, X],
    [M, {}, M, { ok: true, region: M }],
  ],
};

test('region rules keep their v1 verdicts', () => {
  for (const dep of Object.keys(REGION) as ReviewedDeploymentKey[]) {
    const descriptor = reviewedDescriptorForDeployment(dep);
    for (const [evidence, attrs, scopeRegion, expected] of REGION[dep]) {
      const want: RegionVerdict =
        typeof expected === 'string'
          ? { ok: false, code: expected as 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH' }
          : expected;
      assert.deepEqual(descriptor.validateRegionEvidence(evidence, attrs, scopeRegion), want);
    }
  }
});

function fixtureSource(key: string) {
  const s = sourceDefinition(key);
  const m = marketFor(s.market);
  const { headers } = requestContextFor(key);
  return {
    sourceKey: s.key,
    storeName: s.storeName,
    homepage: s.homepage,
    enabled: true,
    policyVersion: s.policy.policyVersion,
    rights: s.policy.rights,
    trustClass: s.trustClass,
    locale: m.locale,
    channel: m.channel,
    assortment: s.assortment,
    boundaryVersion: 1,
    region: m.region,
    ...(Object.keys(headers).length > 0 ? { requestHeaders: headers } : {}),
    items: s.items.map(({ mpn, productId, url }) => ({ mpn, productId, url })),
  };
}

for (const [dep, keys] of DEPLOYMENTS) {
  test(`registry regenerates ${dep} and hits every existing pin`, async () => {
    const d = reviewedDescriptorForDeployment(dep);
    const raw = JSON.parse(await readFile(d.watchlistPath, 'utf8')) as {
      sources: Record<string, unknown>;
    } & Record<string, unknown>;
    const catalog = JSON.parse(await readFile(d.catalogPath, 'utf8')) as unknown;
    const sources = Object.fromEntries(keys.map((key) => [key, fixtureSource(key)]));
    assert.deepEqual(sources, raw.sources);
    const derived = buildReviewedConfigFromRaw(
      { ...raw, sources },
      catalog,
      { marketKey: d.marketKey, deploymentKey: dep },
    );
    const current = await loadReviewedConfig({ deploymentKey: dep });
    for (const field of ['catalogDigest', 'semanticConfigDigest', 'provisionDigest'] as const) {
      assert.equal(derived[field], current[field]);
    }
    assert.equal(derived.provisionDigest, d.pins.provisionDigest);
    for (const key of keys) {
      assert.equal(derived.boundary(key).boundaryDigest, d.pins.boundaryDigests[key]);
      assert.equal(sourceDefinition(key).market, d.marketKey);
    }
  });
}

test('registry shape and v1 route/origin modules agree', () => {
  assert.deepEqual(
    SOURCES.map((source) => source.key),
    [...ALL_REVIEWED_SOURCE_KEYS],
  );
  assert.deepEqual(
    DEPLOYMENTS.flatMap(([, keys]) => [...keys]).sort(),
    [...ALL_REVIEWED_SOURCE_KEYS].sort(),
  );
  assert.deepEqual(
    MARKETS.map((market) => market.key),
    [...PUBLIC_CONTRIBUTING_DEPLOYMENTS],
  );
  assert.deepEqual(
    SOURCES.filter((source) => source.legacyRequestContextId !== undefined).map((source) => source.key),
    ['regard', 'citilink'],
  );
  for (const source of SOURCES) {
    assert.equal(reviewedOriginForSourceKey(source.key), originFor(source.key));
  }
  for (const key of US_SOURCE_KEYS) {
    const route = US_PRODUCT_ROUTES[key];
    const source = sourceDefinition(key);
    assert.deepEqual(
      [
        route.sellerName,
        route.homepage,
        route.origin,
        route.assortment,
        route.requestContextId,
        route.adapterBuild,
        [{ mpn: route.mpn, productId: route.productId, url: route.url }],
      ],
      [
        source.storeName,
        source.homepage,
        originFor(key),
        source.assortment,
        requestContextFor(key).id,
        adapterBuildFor(key),
        source.items,
      ],
    );
  }
  const kns = sourceDefinition('kns');
  const ru = marketFor('ru-moscow');
  assert.deepEqual(
    [
      KNS_URL,
      KNS_ORIGIN,
      KNS_REQUIRED.productId,
      KNS_REQUIRED.mpn,
      KNS_REQUIRED.requestContextId,
      KNS_SCOPE.assortment,
      KNS_SCOPE.region,
      KNS_SCOPE.locale,
      KNS_SCOPE.timezone,
    ],
    [
      kns.items[0]?.url,
      originFor('kns'),
      kns.items[0]?.productId,
      kns.items[0]?.mpn,
      requestContextFor('kns').id,
      kns.assortment,
      ru.region,
      ru.locale,
      ru.tz,
    ],
  );
});
