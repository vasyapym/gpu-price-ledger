import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SourceScope } from '../src/domain/adapter.ts';
import { CitilinkAdapter } from '../src/sources/citilink/adapter.ts';

const scope: SourceScope = {
  sourceKey: 'citilink',
  country: 'RU',
  region: 'Москва',
  locale: 'ru-RU',
  channel: 'web',
  assortment: 'watchlist:test',
  boundaryVersion: 1,
  timezone: 'Europe/Moscow',
};

function captureFor(pid: string, bytes: Uint8Array, url = `https://www.citilink.ru/product/test-${pid}/`) {
  return {
    requestKey: `product:${pid}`,
    url,
    finalUrl: url,
    status: 200,
    bytes,
    fetchedAt: '2026-12-18T22:30:00.000Z',
    verifiedAt: '2026-12-18T22:30:00.000Z',
  };
}

test('Citilink adapter decodes productBase for all watchlist fixtures', async () => {
  const adapter = new CitilinkAdapter();
  const cases = [
    { pdi: '2192810', id: '2192810', mpn: 'NE63060U19K9-PG190L', price: '52160', date: '2026-12-19' },
    { pdi: '2100619', id: '2100619', mpn: 'DUAL-RTX5060TI-O16G', price: '122820', date: '2026-12-19' },
    { pdi: '2083401', id: '2083401', mpn: 'GV-N507TGAMING OC-16GD', price: '215000', date: '2026-12-19' },
    { pdi: '2106127', id: '2106127', mpn: 'DUAL-RTX5070-O12G', price: '150700', date: '2026-12-29' },
  ];
  for (const item of cases) {
    const bytes = await readFile(
      path.resolve(`fixtures/sources/citilink/pages/${item.date}/product-${item.pdi}.html`),
    );
    const page = adapter.decode(scope, captureFor(item.pdi, bytes));
    assert.equal(page.terminal, true);
    assert.deepEqual(page.issues, []);
    assert.equal(page.rows.length, 1);
    const row = page.rows[0];
    assert.ok(row);
    assert.equal(row.itemKey, item.id);
    assert.equal(row.listingKey, `product:${item.id}`);
    assert.equal(row.sellerKey, 'citilink');
    assert.equal(row.sellerName, 'Citilink');
    assert.equal(row.mpn, item.mpn);
    assert.equal(row.price, item.price);
    assert.equal(row.currency, 'RUB');
    assert.equal(row.condition, 'new');
    assert.equal(row.stock, 'in_stock');
    assert.equal(row.terms, 'regular');
    assert.equal(row.tax, 'unknown');
    assert.equal(row.regionEvidence, 'Москва');
    assert.equal(row.locator, 'next:productBase');
    assert.equal(row.attrs.cityId, 'msk_cl');
  }
});

test('Citilink adapter rejects missing next data, region mismatch and never chooses club price', async () => {
  const adapter = new CitilinkAdapter();
  const broken = adapter.decode(scope, captureFor('broken', Buffer.from('<html>challenge</html>')));
  assert.equal(broken.rows.length, 0);
  assert.ok(broken.issues.some((issue) => issue.code === 'NO_NEXT_DATA' && issue.severity === 'scope'));

  const bytes = await readFile(path.resolve('fixtures/sources/citilink/pages/2026-12-19/product-2100619.html'));
  const wrongRegion = adapter.decode({ ...scope, region: 'Санкт-Петербург' }, captureFor('2100619', bytes));
  assert.ok(wrongRegion.issues.some((issue) => issue.code === 'REGION_MISMATCH' && issue.severity === 'scope'));

  const html = bytes.toString('utf8');
  const match = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match?.[1]);
  const nextData = JSON.parse(match[1]) as {
    props: { initialState: { productPage: { productHeader: { payload: { productBase: { price: Record<string, unknown> } } } } } };
  };
  const price = nextData.props.initialState.productPage.productHeader.payload.productBase.price;
  price['current'] = '122820';
  price['club'] = '99999';
  price['clubPriceViewType'] = 'SHOW';
  const mutatedHtml = html.replace(match[0], `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`);
  const page = adapter.decode(scope, captureFor('2100619', Buffer.from(mutatedHtml)));
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows[0]?.price, '122820');
  assert.equal(page.rows[0]?.terms, 'regular');
  assert.equal(page.rows[0]?.attrs.clubPriceRaw, '99999');
});
