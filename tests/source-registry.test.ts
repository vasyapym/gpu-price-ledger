import test from 'node:test';
import assert from 'node:assert/strict';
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
import { readCatalogs, readLock } from '../src/sources/lock.ts';
import { reviewedSourcesOf } from '../src/sources/reviewed.ts';
import { REVIEWED_SCOPE } from '../src/sources/kns/request.ts';

const ORIGIN: Record<string, string> = {
  regard: 'https://www.regard.ru',
  citilink: 'https://www.citilink.ru',
  beachaudio: 'https://www.beachaudio.com',
  hssl: 'https://hssl.us',
  staples: 'https://www.staples.com',
  'asus-eshop-us': 'https://eshop.asus.com',
  kns: 'https://www.kns.ru',
};

test('registry shape, reviewed requests, origins and public links are closed', () => {
  assert.deepEqual(
    sourceKeysFor('us-online').slice(0, 4),
    ['beachaudio', 'hssl', 'staples', 'asus-eshop-us'],
  );
  const lock = readLock();
  for (const source of SOURCES) {
    assert.match(lock[`${source.key}@${source.release}`] ?? '', /^[0-9a-f]{64}$/, source.key);
  }
  assert.ok(Object.keys(lock).every((id) => SOURCES.some((source) => id.startsWith(`${source.key}@`))));
  assert.deepEqual(
    SOURCES.slice(0, 7).map((source) => source.key),
    ['regard', 'citilink', 'beachaudio', 'hssl', 'staples', 'asus-eshop-us', 'kns'],
  );
  assert.deepEqual(RF_SHEET_COLUMNS.map((s) => s.key), ['citilink', 'regard']);
  assert.ok(RF_SHEET_COLUMNS.every((s) => s.market === 'ru-moscow' && SOURCES.includes(s)));
  assert.deepEqual(
    MARKETS.map((market) => market.key),
    ['us-online', 'ru-moscow', 'tw-online', 'kr-online', 'jp-online'],
  );
  assert.deepEqual(
    SOURCES.filter((source) => source.legacyRequestContextId !== undefined).map((source) => source.key),
    ['regard', 'citilink'],
  );
  assert.deepEqual(
    SOURCES.filter((source) => source.publicLink !== undefined).map((source) => source.key),
    ['regard', 'citilink'],
  );
  for (const [key, origin] of Object.entries(ORIGIN)) {
    assert.equal(originFor(key), origin, key);
  }
  for (const source of SOURCES) {
    assert.equal(source.adapter.make(source.adapter.version).key, source.key);
  }

  const reviewed = reviewedSourcesOf(SOURCES, readCatalogs(), readLock());
  assert.deepEqual(reviewed.map((source) => source.key), SOURCES.map((source) => source.key));
  for (const source of reviewed) {
    const definition = sourceDefinition(source.key);
    const market = marketFor(definition.market);
    assert.equal(source.sellerKey, source.key);
    assert.equal(source.adapterBuild, `${source.key}@${definition.adapter.version}`);
    assert.equal(source.adapterBuild, adapterBuildFor(source.key));
    assert.equal(source.requestContextId, requestContextFor(source.key).id);
    for (const [name, value] of Object.entries(market.requestHeaders)) {
      assert.equal(source.requestHeaders[name], value, `${source.key} ${name}`);
    }
    const first = source.adapter.make(source.adapter.version);
    const second = source.adapter.make(source.adapter.version);
    assert.equal(first.key, source.key);
    assert.notEqual(first, second);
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
  for (const key of Object.keys(requests) as Array<keyof typeof requests>) {
    assert.deepEqual(
      reviewedRequestFor(key, key === 'kns' ? 'ru-moscow' : 'us-online'),
      requests[key],
    );
  }

  const stores = {
    beachaudio: ['Beach Audio', 'https://www.beachaudio.com', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 'beachaudio@1.0.0'],
    hssl: ['HSSL Technologies', 'https://hssl.us', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 'hssl@1.0.0'],
    staples: ['Staples', 'https://www.staples.com', 'watchlist:rtx-5060-8gb-gddr7-desktop', 'staples@1.0.0'],
    'asus-eshop-us': ['ASUS eShop USA', 'https://eshop.asus.com', 'watchlist:rtx-5060-8gb-gddr7-desktop', 'asus-eshop-us@1.0.0'],
  } as const;
  for (const key of Object.keys(stores) as Array<keyof typeof stores>) {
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
