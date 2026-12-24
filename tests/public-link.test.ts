import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safePublicHref,
  validatePublicProductUrl,
} from '../src/domain/public-link.ts';
import { usRoute, US_SOURCE_KEYS } from './helpers/us-fixtures.ts';

test('public product links accept only exact reviewed US routes per source', () => {
  for (const sourceKey of US_SOURCE_KEYS) {
    const route = usRoute(sourceKey);
    assert.equal(validatePublicProductUrl(route.url, sourceKey), route.url);
    assert.equal(safePublicHref(route.url, sourceKey), route.url);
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
  const hssl = usRoute('hssl');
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
      usRoute('staples').url.replace('product_24645449', 'product_24700734'),
      'staples',
    ),
    null,
  );
  assert.equal(
    validatePublicProductUrl(
      usRoute('beachaudio').url.replace('msi-rtx5060ti16gventus2xocblackplus', 'asustuf'),
      'beachaudio',
    ),
    null,
  );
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
  assert.equal(validatePublicProductUrl(usRoute('beachaudio').url, 'regard'), null);
});
