import test from 'node:test';
import assert from 'node:assert/strict';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import {
  manualOffersSnapshot,
  validateManualOfferRecord,
  type ManualOfferRecord,
} from '../src/public-page/manual-offers.ts';
import { composeMarketProjection, type ContributorSnapshot } from '../src/public-page/market-projection.ts';

const ASUS = 'asus-dual-rtx5060ti-o16g';
const ASUS_CONFIG = 'rtx-5060-ti-16gb-gddr7-desktop';

test('manual offers compose into the common market cut and create a genuine comparison', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const record: ManualOfferRecord = validateManualOfferRecord(
    {
      id: `ru-moscow:${ASUS}:manual:compday`,
      market: 'ru-moscow',
      boardSlug: ASUS,
      configSlug: ASUS_CONFIG,
      storeKey: 'manual:compday',
      storeName: 'CompDay',
      sellerName: null,
      url: 'https://www.compday.ru/komplektuyuszie/videokarty/571188.htm',
      priceMinor: '11800000',
      currency: 'RUB',
      tax: 'unknown',
      shippingMinor: null,
      verifiedAt: '2026-12-21T09:02:13.000Z',
    },
    config,
    0,
  );
  const existing: ContributorSnapshot = {
    status: 'snapshot',
    config,
    marketKey: 'ru-moscow',
    scheduledMs: Date.parse('2026-12-20T13:00:00.000Z'),
    asOfMs: Date.parse('2026-12-20T13:42:00.000Z'),
    offers: [
      {
        observationId: '1',
        store: { key: 'regard', name: 'Регард' },
        seller: { key: 'regard', name: 'Регард' },
        boardSlug: ASUS,
        configSlug: ASUS_CONFIG,
        url: 'https://www.regard.ru/product/asus-dual-rtx5060ti-o16g',
        price: { minor: '11999000', currency: 'RUB', tax: 'unknown' },
        shipping: null,
        verifiedAt: '2026-12-20T13:25:00.000Z',
        verifiedMs: Date.parse('2026-12-20T13:25:00.000Z'),
        freshUntil: new Date(Date.parse('2026-12-20T13:25:00.000Z') + 36 * 3600_000).toISOString(),
      },
    ],
  };
  const manual = manualOffersSnapshot(config, [record], [existing]);
  assert.ok(manual);
  const outcome = composeMarketProjection([existing, manual], config);
  assert.equal(outcome.status, 'edition');
  if (outcome.status !== 'edition') return;
  const board = outcome.projection.boards.find((row) => row.board.slug === ASUS);
  assert.ok(board);
  assert.equal(board.classification, 'comparison');
  assert.equal(board.lanes.length, 1);
  assert.equal(board.lanes[0]!.offers.length, 2);
  assert.deepEqual(
    board.lanes[0]!.offers.map((offer) => [offer.store.name, offer.price.minor]),
    [
      ['CompDay', '11800000'],
      ['Регард', '11999000'],
    ],
  );
  assert.equal(board.lanes[0]!.comparable, true);
  assert.equal(outcome.projection.asOf, '2026-12-21T09:02:13.000Z');
});

test('manual offer validation rejects wrong catalog, currency and non-https links', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const base = {
    id: 'x',
    market: 'ru-moscow',
    boardSlug: ASUS,
    configSlug: ASUS_CONFIG,
    storeKey: 'manual:shop',
    storeName: 'Shop',
    sellerName: null,
    url: 'https://www.compday.ru/komplektuyuszie/videokarty/571188.htm',
    priceMinor: '100000',
    currency: 'RUB',
    tax: 'unknown',
    shippingMinor: null,
    verifiedAt: '2026-12-21T09:02:13.000Z',
  };
  assert.throws(() => validateManualOfferRecord({ ...base, url: 'http://example.com/x' }, config, 0), /https/);
  assert.throws(() => validateManualOfferRecord({ ...base, currency: 'USD' }, config, 0), /currency/);
  assert.throws(
    () => validateManualOfferRecord({ ...base, boardSlug: 'not-a-board' }, config, 0),
    /catalog/,
  );
});

test('a stale manual offer does not win a later market cut', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const record = validateManualOfferRecord(
    {
      id: `ru-moscow:${ASUS}:manual:compday`,
      market: 'ru-moscow',
      boardSlug: ASUS,
      configSlug: ASUS_CONFIG,
      storeKey: 'manual:compday',
      storeName: 'CompDay',
      sellerName: null,
      url: 'https://www.compday.ru/komplektuyuszie/videokarty/571188.htm',
      priceMinor: '11800000',
      currency: 'RUB',
      tax: 'unknown',
      shippingMinor: null,
      verifiedAt: '2026-12-21T09:02:13.000Z',
    },
    config,
    0,
  );
  const later: ContributorSnapshot = {
    status: 'snapshot',
    config,
    marketKey: 'ru-moscow',
    scheduledMs: Date.parse('2026-12-23T13:00:00.000Z'),
    asOfMs: Date.parse('2026-12-23T13:42:00.000Z'),
    offers: [],
  };
  const manual = manualOffersSnapshot(config, [record], [later]);
  assert.ok(manual);
  const outcome = composeMarketProjection([later, manual], config);
  assert.equal(outcome.status, 'edition');
  if (outcome.status !== 'edition') return;
  assert.equal(outcome.projection.offerCount, 0);
});

test('a manual offer under a tracked source name suppresses that source gap', async () => {
  const config = await loadMarketConfig('us-online');
  const board = 'asus-prime-rtx-5060-8gb-oc';
  const record = validateManualOfferRecord(
    {
      id: `us-online:${board}:manual:jar-hearts`,
      market: 'us-online',
      boardSlug: board,
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      storeKey: 'manual:jar-hearts',
      storeName: 'Jar Hearts',
      sellerName: null,
      url: 'https://jarhearts.com/products/asus-prime-rtx5060-o8g-geforce-rtx-5060-8gb-oc-graphics-card/',
      priceMinor: '53499',
      currency: 'USD',
      tax: 'unknown',
      shippingMinor: null,
      verifiedAt: '2026-12-29T05:33:34.000Z',
    },
    config,
    0,
  );
  const existing: ContributorSnapshot = {
    status: 'snapshot',
    config,
    marketKey: 'us-online',
    scheduledMs: Date.parse('2026-12-28T14:00:00.000Z'),
    asOfMs: Date.parse('2026-12-28T14:00:00.000Z'),
    offers: [],
  };
  const manual = manualOffersSnapshot(config, [record], [existing]);
  assert.ok(manual);
  const outcome = composeMarketProjection([existing, manual], config);
  assert.equal(outcome.status, 'edition');
  if (outcome.status !== 'edition') return;
  const projected = outcome.projection.boards.find((row) => row.board.slug === board);
  assert.ok(projected);
  assert.equal(
    projected.sources.find((source) => source.sourceKey === 'jarhearts')?.state,
    'eligible',
  );
  assert.equal(projected.lanes[0]?.offers[0]?.store.name, 'Jar Hearts');
});
