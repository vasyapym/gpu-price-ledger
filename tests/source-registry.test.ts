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
import { MARKETS, marketFor } from '../src/markets.ts';
import {
  adapterBuildFor,
  originFor,
  requestContextFor,
  reviewedRequestFor,
  RF_SHEET_COLUMNS,
  sourceDefinition,
  sourceKeysFor,
  SOURCES,
} from '../src/sources/registry.ts';
import { REVIEWED_SCOPE } from '../src/sources/kns/request.ts';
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

test('registry shape, reviewed requests, origins and public links are closed', () => {
  const US_SOURCE_KEYS = sourceKeysFor('us-online');
  assert.deepEqual(US_SOURCE_KEYS, ['beachaudio', 'hssl', 'staples', 'asus-eshop-us']);
  assert.deepEqual(
    SOURCES.map((source) => source.key),
    [...ALL_REVIEWED_SOURCE_KEYS],
  );
  assert.deepEqual(
    DEPLOYMENTS.flatMap(([, keys]) => [...keys]).sort(),
    [...ALL_REVIEWED_SOURCE_KEYS].sort(),
  );
  assert.deepEqual(RF_SHEET_COLUMNS.map((s) => s.key), ['citilink', 'regard']);
  assert.ok(RF_SHEET_COLUMNS.every((s) => s.market === 'ru-moscow' && SOURCES.includes(s)));
  assert.deepEqual(
    MARKETS.map((market) => market.key),
    [...PUBLIC_CONTRIBUTING_DEPLOYMENTS],
  );
  assert.deepEqual(
    SOURCES.filter((source) => source.legacyRequestContextId !== undefined).map((source) => source.key),
    ['regard', 'citilink'],
  );
  assert.deepEqual(
    SOURCES.filter((source) => source.publicLink !== undefined).map((source) => source.key),
    ['regard', 'citilink'],
  );
  for (const source of SOURCES) {
    assert.equal(originFor(source.key), ORIGIN[source.key]);
    assert.equal(source.adapter.make(source.adapter.version).key, source.key);
  }

  const requests = {
    beachaudio: {
      key: 'product:21290716',
      url: 'https://www.beachaudio.com/msi-rtx5060ti16gventus2xocblackplus-vga-msi-rtx-5060-ti-16g-ventus-2x-oc-black-plus-r/',
      origin: 'https://www.beachaudio.com',
      productId: '21290716',
      mpn: 'G506T-16V2CBP',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      sellerKey: 'beachaudio',
      requestContextId: 'beachaudio-us-online-v1',
      purpose: 'product',
    },
    hssl: {
      key: 'product:HS-MSI-G506T-16V2CBP',
      url: 'https://hssl.us/msi-nvidia-geforce-rtx-5060-ti-pci-express-5-0-x16-16gb-gddr7-displayport-x-3-v2-1b-hdmi-x-1-as-specified-in-hdmi-2-1b-up-to-4k-480hz-or-8k-120hz-with-dsc-gaming-vrr-hdr-g506t-16v2cbp/',
      origin: 'https://hssl.us',
      productId: 'HS-MSI-G506T-16V2CBP',
      mpn: 'G506T-16V2CBP',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      sellerKey: 'hssl',
      requestContextId: 'hssl-us-online-v1',
      purpose: 'product',
    },
    staples: {
      key: 'product:24645449',
      url: 'https://www.staples.com/pny-geforce-rtx-5060-gddr7-gen-5-nvidia-geforce-pci-express-5-0-8gb-gaming-graphics-card-28-mhz-black-vcg50608dfxpb1-o/product_24645449',
      origin: 'https://www.staples.com',
      productId: '24645449',
      mpn: 'VCG50608DFXPB1-O',
      boardSlug: 'pny-rtx-5060-8gb-oc-dual-fan',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      sellerKey: 'staples',
      requestContextId: 'staples-us-online-v1',
      purpose: 'product',
    },
    'asus-eshop-us': {
      key: 'product:38884',
      url: 'https://eshop.asus.com/us/90yv0n10-mvaa00-asus-prime-geforce-rtxtm-5060-8gb-gddr7-oc-edition.html',
      origin: 'https://eshop.asus.com',
      productId: '38884',
      mpn: 'PRIME-RTX5060-O8G',
      boardSlug: 'asus-prime-rtx-5060-8gb-oc',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      sellerKey: 'asus-eshop-us',
      requestContextId: 'asus-eshop-us-us-online-v1',
      purpose: 'product',
    },
    kns: {
      key: 'product:758716',
      url: 'https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/',
      origin: 'https://www.kns.ru',
      productId: '758716',
      mpn: 'DUAL-RTX5060TI-O16G',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      sellerKey: 'kns',
      requestContextId: 'kns-ru-moscow-v1',
      purpose: 'product',
    },
  } as const;
  for (const key of US_SOURCE_KEYS as Array<keyof typeof requests>) {
    assert.deepEqual(reviewedRequestFor(key, 'us-online'), requests[key]);
  }
  assert.deepEqual(reviewedRequestFor('kns', 'ru-moscow'), requests.kns);

  const stores = {
    beachaudio: ['Beach Audio', 'https://www.beachaudio.com', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 'beachaudio@1.0.0'],
    hssl: ['HSSL Technologies', 'https://hssl.us', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 'hssl@1.0.0'],
    staples: ['Staples', 'https://www.staples.com', 'watchlist:rtx-5060-8gb-gddr7-desktop', 'staples@1.0.0'],
    'asus-eshop-us': ['ASUS eShop USA', 'https://eshop.asus.com', 'watchlist:rtx-5060-8gb-gddr7-desktop', 'asus-eshop-us@1.0.0'],
  } as const;
  for (const key of US_SOURCE_KEYS as Array<keyof typeof stores>) {
    const source = sourceDefinition(key);
    assert.deepEqual(
      [source.storeName, source.homepage, source.assortment, adapterBuildFor(key)],
      stores[key],
    );
    assert.equal(source.items.length, 1);
    assert.deepEqual(source.items[0], {
      mpn: requests[key].mpn,
      productId: requests[key].productId,
      url: requests[key].url,
    });
  }

  assert.deepEqual(REVIEWED_SCOPE, {
    sourceKey: 'kns',
    country: 'RU',
    region: 'Москва',
    locale: 'ru-RU',
    channel: 'web',
    assortment: 'watchlist:rtx-5060-ti-16gb',
    boundaryVersion: 1,
    timezone: 'Europe/Moscow',
  });
  assert.equal(reviewedRequestFor('beachaudio', 'ru-moscow'), null);
  assert.equal(reviewedRequestFor('regard', 'ru-moscow'), null);
  assert.equal(reviewedRequestFor('unknown-source', 'us-online'), null);
});
