import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safePublicHref,
  validatePublicProductUrl,
} from '../src/domain/public-link.ts';
import {
  US_PRODUCT_ROUTES,
  US_SOURCE_KEYS,
  isReviewedUsProductUrl,
  usProductRoute,
  usProductRouteForUrl,
} from '../src/domain/us-routes.ts';

test('public product links accept only exact reviewed US routes per source', () => {
  for (const sourceKey of US_SOURCE_KEYS) {
    const route = US_PRODUCT_ROUTES[sourceKey];
    assert.equal(validatePublicProductUrl(route.url, sourceKey), route.url);
    assert.equal(safePublicHref(route.url, sourceKey), route.url);
    assert.equal(isReviewedUsProductUrl(sourceKey, route.url), true);
    assert.equal(usProductRouteForUrl(route.url)?.sourceKey, sourceKey);
    // Host-only or same-origin arbitrary path is not enough.
    assert.equal(validatePublicProductUrl(`${route.origin}/arbitrary-product/`, sourceKey), null);
    assert.equal(validatePublicProductUrl(`${route.origin}/`, sourceKey), null);
    // Query and fragment variants of the exact route fail.
    assert.equal(validatePublicProductUrl(`${route.url}?ref=test`, sourceKey), null);
    assert.equal(validatePublicProductUrl(`${route.url}#details`, sourceKey), null);
    // Credentials, nonstandard port and plain HTTP are rejected by shared URL rules.
    assert.equal(validatePublicProductUrl(route.url.replace('https://', 'https://user:pass@'), sourceKey), null);
    assert.equal(validatePublicProductUrl(route.url.replace(/^https:\/\/([^/]+)/, 'https://$1:8443'), sourceKey), null);
    assert.equal(validatePublicProductUrl(route.url.replace(/^https:/, 'http:'), sourceKey), null);
    // A URL reviewed for one source cannot be projected under another source key.
    for (const other of US_SOURCE_KEYS) {
      if (other === sourceKey) continue;
      assert.equal(validatePublicProductUrl(route.url, other), null);
    }
  }
  // HSSL trailing-slash route is exact; the initially redirecting no-slash spelling is not public.
  const hssl = US_PRODUCT_ROUTES.hssl;
  assert.equal(validatePublicProductUrl(hssl.url.replace(/\/$/, ''), 'hssl'), null);
  // ASUS route is exact US model canonical, not the Dual Ti sibling canonical.
  assert.equal(
    validatePublicProductUrl(
      'https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html',
      'asus-eshop-us',
    ),
    null,
  );
  // Swapped product paths/IDs on the right host are rejected.
  assert.equal(
    validatePublicProductUrl(
      US_PRODUCT_ROUTES.staples.url.replace('product_24645449', 'product_24700734'),
      'staples',
    ),
    null,
  );
  assert.equal(
    validatePublicProductUrl(
      US_PRODUCT_ROUTES.beachaudio.url.replace('msi-rtx5060ti16gventus2xocblackplus', 'asustuf'),
      'beachaudio',
    ),
    null,
  );
});

test('US route descriptors preserve exact source/product/seller identity conventions', () => {
  assert.deepEqual([...US_SOURCE_KEYS], ['beachaudio', 'hssl', 'staples', 'asus-eshop-us']);
  assert.equal(usProductRoute('quill'), null);
  assert.equal(usProductRouteForUrl('https://www.quill.com/cbs/55538823.html'), null);
  const expected: Record<string, { productId: string; mpn: string; boardSlug: string; configSlug: string; contextId: string }> = {
    beachaudio: {
      productId: '21290716',
      mpn: 'G506T-16V2CBP',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      contextId: 'beachaudio-us-online-v1',
    },
    hssl: {
      productId: 'HS-MSI-G506T-16V2CBP',
      mpn: 'G506T-16V2CBP',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      contextId: 'hssl-us-online-v1',
    },
    staples: {
      productId: '24645449',
      mpn: 'VCG50608DFXPB1-O',
      boardSlug: 'pny-rtx-5060-8gb-oc-dual-fan',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      contextId: 'staples-us-online-v1',
    },
    'asus-eshop-us': {
      productId: '38884',
      mpn: 'PRIME-RTX5060-O8G',
      boardSlug: 'asus-prime-rtx-5060-8gb-oc',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      contextId: 'asus-eshop-us-us-online-v1',
    },
  };
  for (const sourceKey of US_SOURCE_KEYS) {
    const route = US_PRODUCT_ROUTES[sourceKey];
    const want = expected[sourceKey]!;
    assert.equal(route.sourceKey, sourceKey);
    assert.equal(route.sellerKey, sourceKey);
    assert.equal(route.productId, want.productId);
    assert.equal(typeof route.productId, 'string');
    assert.equal(route.mpn, want.mpn);
    assert.equal(route.boardSlug, want.boardSlug);
    assert.equal(route.configSlug, want.configSlug);
    assert.equal(route.assortment, `watchlist:${want.configSlug}`);
    assert.equal(route.adapterBuild, `${sourceKey}@1.0.0`);
    assert.equal(route.requestContextId, want.contextId);
    assert.equal(route.key, `product:${want.productId}`);
    assert.equal(route.listingKey, `product:${want.productId}`);
    assert.equal(route.origin, route.homepage);
    assert.equal(route.country, 'US');
    assert.equal(route.marketKey, 'us-online');
    assert.equal(route.locale, 'en-US');
    assert.equal(route.channel, 'web');
    assert.equal(route.timezone, 'America/New_York');
    assert.equal(route.boundaryVersion, 1);
    assert.equal(route.policyVersion, 1);
    assert.equal(route.rulesVersion, 'us-1');
    assert.equal(route.catalogVersion, 'us-1');
  }
});

test('RF public-link validation behavior is preserved alongside the US exact routes', () => {
  const regard = 'https://www.regard.ru/product/493607/rtx5060ti';
  const citilink = 'https://www.citilink.ru/product/videokarta-2100619/';
  assert.equal(validatePublicProductUrl(regard, 'regard'), regard);
  assert.equal(validatePublicProductUrl(citilink, 'citilink'), citilink);
  assert.equal(validatePublicProductUrl(regard, 'citilink'), null);
  assert.equal(validatePublicProductUrl(citilink, 'regard'), null);
  assert.equal(validatePublicProductUrl('http://www.regard.ru/product/493607/x', 'regard'), null);
  assert.equal(validatePublicProductUrl('https://www.regard.ru/product/493607/x?q=1', 'regard'), 'https://www.regard.ru/product/493607/x?q=1');
  assert.equal(validatePublicProductUrl(regard), regard);
  assert.equal(validatePublicProductUrl('https://example.test/any', 'unknown-source'), 'https://example.test/any');
  // Adding US exact validation did not widen RF or generic origins.
  assert.equal(validatePublicProductUrl(US_PRODUCT_ROUTES.beachaudio.url, 'regard'), null);
});
