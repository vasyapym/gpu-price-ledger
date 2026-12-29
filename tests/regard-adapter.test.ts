import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SourceScope } from '../src/domain/adapter.ts';
import { RegardAdapter } from '../src/sources/regard/adapter.ts';

const scope: SourceScope = {
  sourceKey: 'regard',
  country: 'RU',
  region: 'Москва',
  locale: 'ru-RU',
  channel: 'web',
  assortment: 'watchlist:test',
  boundaryVersion: 1,
  timezone: 'Europe/Moscow',
};

function captureFor(pid: string, bytes: Uint8Array, url = `https://www.regard.ru/product/${pid}/test`) {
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

test('Regard adapter decodes Product JSON-LD for all watchlist fixtures', async () => {
  const adapter = new RegardAdapter();
  const cases = [
    { pid: '795365', sku: '795365', mpn: 'NE63060U19K9-PG190L', price: '51990.00', date: '2026-12-19' },
    { pid: '493607', sku: '493607', mpn: 'DUAL-RTX5060TI-O16G', price: '119990.00', date: '2026-12-19' },
    { pid: '730436', sku: '730436', mpn: 'GV-N507TGAMING OC-16GD', price: '219990.00', date: '2026-12-19' },
    { pid: '745582', sku: '745582', mpn: 'DUAL-RTX5070-O12G', price: '162980.00', date: '2026-12-29' },
  ];
  for (const item of cases) {
    const bytes = await readFile(
      path.resolve(`fixtures/sources/regard/pages/${item.date}/product-${item.pid}.html`),
    );
    const page = adapter.decode(scope, captureFor(item.pid, bytes));
    assert.equal(page.terminal, true);
    assert.deepEqual(page.issues, []);
    assert.equal(page.rows.length, 1);
    const row = page.rows[0];
    assert.ok(row);
    assert.equal(row.itemKey, item.sku);
    assert.equal(row.listingKey, `product:${item.sku}`);
    assert.equal(row.sellerKey, 'regard');
    assert.equal(row.sellerName, 'Regard');
    assert.equal(row.mpn, item.mpn);
    assert.equal(row.price, item.price);
    assert.equal(row.currency, 'RUB');
    assert.equal(row.condition, 'new');
    assert.equal(row.stock, 'in_stock');
    assert.equal(row.terms, 'regular');
    assert.equal(row.tax, 'unknown');
    assert.equal(row.regionEvidence, 'Москва');
    assert.equal(row.locator, 'jsonld:Product');
    assert.match(row.url, /^https:\/\/www\.regard\.ru\/product\//);
  }
});

test('Regard adapter rejects pages with no Product JSON-LD and region mismatch', async () => {
  const adapter = new RegardAdapter();
  const broken = adapter.decode(scope, captureFor('broken', Buffer.from('<html><body>challenge</body></html>')));
  assert.equal(broken.rows.length, 0);
  assert.ok(broken.issues.some((issue) => issue.code === 'NO_PRODUCT_JSONLD' && issue.severity === 'scope'));

  const bytes = await readFile(path.resolve('fixtures/sources/regard/pages/2026-12-19/product-493607.html'));
  const wrongRegion = adapter.decode({ ...scope, region: 'Санкт-Петербург' }, captureFor('493607', bytes));
  assert.ok(wrongRegion.issues.some((issue) => issue.code === 'REGION_MISMATCH' && issue.severity === 'scope'));
});
