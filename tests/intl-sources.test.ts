import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Capture, SourceScope } from '../src/domain/adapter.ts';
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import { marketFor } from '../src/markets.ts';
import { sheetMoney } from '../src/public-page/sheet-format.ts';
import { sourceDefinition, reviewedRequestFor, adapterBuildFor } from '../src/sources/registry.ts';

const CASES = [
  { key: 'sinya', file: 'sinya-221664.html', expected: 'sinya-expected.json', country: 'TW', currency: 'TWD', region: 'TW-online' },
  { key: 'pckoubou', file: 'pckoubou-1141787.html', expected: 'pckoubou-expected.json', country: 'JP', currency: 'JPY', region: 'JP-online' },
  { key: 'dospara', file: 'dospara-IC648159.html', expected: 'dospara-expected.json', country: 'JP', currency: 'JPY', region: 'JP-online' },
  { key: 'compuzone', file: 'compuzone-1272554.html', expected: 'compuzone-expected.json', country: 'KR', currency: 'KRW', region: 'KR-online' },
] as const;

async function fixture(name: string): Promise<string> {
  return readFile(path.resolve('fixtures/sources/intl/pages', name), 'utf8');
}

async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(path.resolve('fixtures/sources/intl/pages', name)));
}

function scopeFor(key: string): SourceScope {
  const source = sourceDefinition(key);
  const market = marketFor(source.market);
  return {
    sourceKey: key,
    country: market.country,
    region: market.region,
    locale: market.locale,
    channel: market.channel,
    assortment: source.assortment,
    boundaryVersion: source.release,
    timezone: market.tz,
  };
}

function captureFor(key: string, body: string | Uint8Array, over: Partial<Capture> = {}): Capture {
  const route = reviewedRequestFor(key, sourceDefinition(key).market)!;
  return {
    requestKey: route.key,
    url: route.url,
    finalUrl: route.url,
    status: 200,
    bytes: typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body),
    fetchedAt: '2026-12-29T07:00:00.000Z',
    verifiedAt: '2026-12-29T07:00:00.000Z',
    ...over,
  };
}

for (const item of CASES) test(`${item.key}: expected reading; wrong MPN, empty and challenge pages are refused`, async () => {
  const source = sourceDefinition(item.key);
  const route = source.reviewedRequest!;
  assert.equal(source.market, item.country === 'TW' ? 'tw-online' : item.country === 'KR' ? 'kr-online' : 'jp-online');
  assert.equal(route.mpn, (JSON.parse(await fixture(item.expected)) as { printedMpn: string }).printedMpn);
  const adapter = source.adapter.make(adapterBuildFor(item.key).split('@')[1]!);
  assert.equal(adapterBuildFor(item.key), `${item.key}@1.0.0`);
  const decode = (body: string | Uint8Array, scope: SourceScope = scopeFor(item.key), over: Partial<Capture> = {}) =>
    adapter.decodeRequired!(scope, captureFor(item.key, body, over), route);
  const html = item.key === 'compuzone' ? await fixtureBytes(item.file) : await fixture(item.file);
  const want = JSON.parse(await fixture(item.expected)) as {
    printedMpn: string;
    row: { title: string; brand: string | null; price: string; stock: string; tax: string };
  };
  const page = decode(html);
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  const row = page.rows[0]!;
  assert.deepEqual(
    { title: row.title, brand: row.brand ?? null, price: row.price, stock: row.stock, tax: row.tax },
    want.row,
  );
  assert.equal(row.itemKey, route.productId);
  assert.equal(row.listingKey, `product:${route.productId}`);
  assert.equal(row.sellerKey, item.key);
  assert.equal(row.sellerName, source.storeName);
  assert.equal(row.url, route.url);
  assert.equal(row.mpn, route.mpn);
  assert.equal(row.currency, item.currency);
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.regionEvidence, item.region);
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(validatePublicProductUrl(row.url, item.key), route.url);

  if (item.key === 'compuzone') {
    assert.equal(row.attrs.printedMpn, '');
    assert.match(row.attrs.identityBasis ?? '', /^gtin:4711387994306,name:/);
  } else {
    assert.equal(row.attrs.identityBasis, 'mpn');
  }
  const wrong = item.key === 'compuzone'
    ? Buffer.from(Buffer.from(html).toString('latin1').replaceAll('4711387994306', '4711387994300'), 'latin1')
    : (html as string).split(route.url).map((part) => part.replaceAll(want.printedMpn, 'WRONG-MPN-0')).join(route.url);
  assert.notDeepEqual(wrong, html);
  const challenge = '<!doctype html><title>Just a moment...</title><h1>Checking your browser</h1>';
  for (const bad of [decode(wrong), decode(''), decode(challenge), decode(challenge, scopeFor(item.key), { status: 403 })]) {
    assert.equal(bad.rows.length, 0);
    assert.ok(bad.issues.length > 0);
  }
  const wrongScope = { ...scopeFor(item.key), country: item.country === 'TW' ? 'JP' : item.country === 'KR' ? 'JP' : 'TW' };
  assert.equal(decode(html, wrongScope).rows.length, 0);
});


test('compuzone sold-out page is recognized as explicit out of stock', async () => {
  const source = sourceDefinition('compuzone');
  const route = source.reviewedRequest!;
  const adapter = source.adapter.make(adapterBuildFor('compuzone').split('@')[1]!);
  const bytes = await fixtureBytes('compuzone-1272554-soldout.html');
  const page = adapter.decodeRequired!(scopeFor('compuzone'), captureFor('compuzone', bytes), route);
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0]!.stock, 'out');
  assert.equal(page.rows[0]!.price, '1352490');
});

test('new-market sheet money formatting keeps exact minor units', () => {
  assert.equal(sheetMoney({ minor: '2559000', currency: 'TWD' }), 'NT$25,590');
  assert.equal(sheetMoney({ minor: '2559050', currency: 'TWD' }), 'NT$25,590.50');
  assert.equal(sheetMoney({ minor: '172800', currency: 'JPY' }), '¥172,800');
  assert.equal(sheetMoney({ minor: '71800', currency: 'JPY' }), '¥71,800');
  assert.equal(sheetMoney({ minor: '1249000', currency: 'KRW' }), '₩1,249,000');
});
