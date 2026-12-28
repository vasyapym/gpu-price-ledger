import test from 'node:test';
import assert from 'node:assert/strict';
import type { Capture } from '../src/domain/adapter.ts';
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import { sourceDefinition } from '../src/sources/registry.ts';
import {
  assertNoRow,
  decoderFor,
  loadUsExpected,
  loadUsFixture,
  usCapture,
  usRequired,
  replaceOnce,
  usRoute,
  usScope,
  US_SOURCE_KEYS,
} from './helpers/us-fixtures.ts';

test('US sources resolve distinct seller keys, product IDs and URLs', async () => {
  const sellerKeys = new Set<string>();
  const productIds = new Set<string>();
  const urls = new Set<string>();
  for (const key of US_SOURCE_KEYS) {
    const scope = usScope(key);
    assert.equal(scope.region, null);
    assert.equal(scope.country, 'US');
    const page = decoderFor(key).decode(
      scope,
      usCapture(key, await loadUsFixture(key)),
    );
    assert.deepEqual(page.issues, []);
    assert.equal(page.rows.length, 1);
    const row = page.rows[0]!;
    sellerKeys.add(row.sellerKey);
    productIds.add(row.itemKey);
    urls.add(row.url);
  }
  assert.equal(sellerKeys.size, US_SOURCE_KEYS.length);
  assert.equal(productIds.size, US_SOURCE_KEYS.length);
  assert.equal(urls.size, US_SOURCE_KEYS.length);
});

for (const key of US_SOURCE_KEYS) test(`${key}: expected reading; wrong MPN, empty and challenge pages are refused`, async () => {
  const [html, want, route, adapter] = [await loadUsFixture(key), await loadUsExpected(key), usRoute(key), decoderFor(key)];
  const decode = (body: string, over: Partial<Capture> = {}) => adapter.decodeRequired!(usScope(key), usCapture(key, body, over), usRequired(key));
  const page = decode(html);
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  const row = page.rows[0]!;
  const { title, brand, price, stock, tax } = row;
  assert.deepEqual({ title, brand, price, stock, tax }, want.row);
  assert.equal(row.itemKey, route.productId);
  assert.equal(typeof row.itemKey, 'string');
  assert.equal(row.listingKey, `product:${route.productId}`);
  assert.equal(row.sellerKey, key);
  assert.equal(row.sellerName, sourceDefinition(key).storeName);
  assert.equal(row.url, route.url);
  assert.equal(row.mpn, route.mpn);
  assert.equal(row.currency, 'USD');
  assert.equal(row.shipping, null);
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.regionEvidence, 'US-online');
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(validatePublicProductUrl(row.url, key), route.url);
  const wrong = html.split(route.url).map((part) => part.replaceAll(want.printedMpn, 'WRONG-MPN-0')).join(route.url);
  assert.notEqual(wrong, html);
  const challenge = '<!doctype html><title>Just a moment...</title><h1>Checking your browser</h1>';
  for (const bad of [decode(wrong), decode(''), decode(challenge), decode(challenge, { status: 403 })]) { assertNoRow(bad); assert.ok(bad.issues.length > 0); }
});

test('pcnation and sabrepc: in-stock pages yield an in_stock row', async () => {
  const pcnation = replaceOnce(
    replaceOnce(
      await loadUsFixture('pcnation'),
      '"availability":"https://schema.org/OutOfStock"',
      '"availability":"https://schema.org/InStock"',
    ),
    '<span class="text-[15px] font-semibold text-[#d60404]">Out of Stock</span>',
    '<span class="text-[15px] font-semibold">In Stock</span>',
  );
  const sabrepc = replaceOnce(
    replaceOnce(await loadUsFixture('sabrepc'), '"inventory":0', '"inventory":12'),
    '<span>Out of Stock</span>',
    '<span>In Stock</span>',
  );
  for (const [key, html] of [['pcnation', pcnation], ['sabrepc', sabrepc]] as const) {
    const page = decoderFor(key).decodeRequired!(usScope(key), usCapture(key, html), usRequired(key));
    assert.deepEqual(page.issues, [], key);
    assert.equal(page.rows.length, 1, key);
    assert.equal(page.rows[0]!.stock, 'in_stock', key);
  }
});

test('aztekcomputers: unavailable stock wording is read as out, not in stock', async () => {
  const base = await loadUsFixture('aztekcomputers');
  for (const wording of ['Unavailable', 'Not available']) {
    const html = replaceOnce(
      replaceOnce(base, '53 Available', wording),
      'https://schema.org/InStock',
      'https://schema.org/OutOfStock',
    );
    const page = decoderFor('aztekcomputers').decodeRequired!(
      usScope('aztekcomputers'),
      usCapture('aztekcomputers', html),
      usRequired('aztekcomputers'),
    );
    assert.deepEqual(page.issues, [], wording);
    assert.equal(page.rows.length, 1, wording);
    assert.equal(page.rows[0]!.stock, 'out', wording);
  }
});
