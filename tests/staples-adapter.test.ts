import test from 'node:test';
import assert from 'node:assert/strict';
import { StaplesAdapter } from '../src/sources/staples/adapter.ts';
import {
  assertNoRow,
  firstJsonLdProduct,
  jsonLdOffer,
  loadUsFixture,
  mutateJsonLd,
  mutateNextData,
  nextDataStaplesState,
  replaceOnce,
  usCapture,
  usRequired,
  usRoute,
  usScope,
} from './helpers/us-fixtures.ts';

const adapter = new StaplesAdapter();
const route = usRoute('staples');

function expectRejected(html: string, code?: string, captureOverrides = {}, requiredOverrides = {}) {
  const page = adapter.decodeRequired(
    usScope('staples'),
    usCapture('staples', html, captureOverrides),
    usRequired('staples', requiredOverrides),
  );
  assertNoRow(page, code);
  return page;
}

function changeProductNames(html: string, transform: (name: string) => string): string {
  let out = mutateJsonLd(html, (value) => {
    const product = Array.isArray(value)
      ? value.find((entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>)['@type'] === 'Product')
      : value;
    if (product && typeof product === 'object' && (product as Record<string, unknown>)['@type'] === 'Product') {
      (product as Record<string, unknown>)['name'] = transform(String((product as Record<string, unknown>)['name'] ?? ''));
    }
  });
  out = mutateNextData(out, (parsed) => {
    const state = nextDataStaplesState(parsed);
    state.product['name'] = transform(String(state.product['name'] ?? ''));
    state.activeProduct['name'] = transform(String(state.activeProduct['name'] ?? ''));
  });
  return out;
}

function appendRecommendation(html: string): string {
  const recommendation = `<script type="application/ld+json">{"@context":"https://schema.org/","@type":"Product","name":"ASUS TUF NVIDIA GeForce RTX 5060 PCI Express 4.0 8GB GDDR6 Gaming Graphics Card","sku":"24700734","mpn":"TUF-RTX5060-O8G-GAMING","brand":{"@type":"Brand","name":"ASUS"},"offers":{"@type":"Offer","url":"/asus-tuf-nvidia-geforce-rtx-5060-pci-express-4-0-8gb-gddr6-gaming-graphics-card-2640-mhz-core-1750-mhz-silver-gray/product_24700734","priceCurrency":"USD","price":637.59,"itemCondition":"https://schema.org/NewCondition","availability":"https://schema.org/InStock","seller":{"@type":"Organization","name":"Staples"}}}</script>`;
  return replaceOnce(html, '</head>', `${recommendation}</head>`);
}

test('Staples decodes reconstructed positive fixture through saved and strict daily paths', async () => {
  const html = await loadUsFixture('staples');
  const scope = usScope('staples');
  const capture = usCapture('staples', html);
  const required = usRequired('staples');
  const saved = adapter.decode(scope, capture);
  const daily = adapter.decodeRequired(scope, capture, required);
  assert.deepEqual(saved.issues, []);
  assert.deepEqual(daily.issues, []);
  assert.deepEqual(saved.rows, daily.rows);
  assert.equal(saved.terminal, true);
  assert.equal(saved.rows.length, 1);
  const row = saved.rows[0]!;
  assert.equal(row.itemKey, '24645449');
  assert.equal(row.listingKey, 'product:24645449');
  assert.equal(row.sellerKey, 'staples');
  assert.equal(row.sellerName, 'Staples');
  assert.equal(row.url, route.url);
  assert.equal(row.brand, 'PNY');
  assert.equal(row.mpn, 'VCG50608DFXPB1-O');
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.tax, 'unknown');
  assert.equal(row.stock, 'in_stock');
  assert.equal(row.price, '461.29');
  assert.equal(row.currency, 'USD');
  assert.equal(row.shipping, null);
  assert.equal(row.regionEvidence, 'US-online');
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(row.attrs.structuredModel, 'VCG50608DFXPB1O');
  assert.equal(row.attrs.jsonLdMpn, 'VCG50608DFXPB1O');
  assert.equal(row.attrs.activeProductModel, 'VCG50608DFXPB1O');
  assert.equal(row.attrs.displayModel, 'VCG50608DFXPB1-O');
  assert.equal(row.attrs.availabilityRaw, 'https://schema.org/LimitedAvailability');
  assert.match(row.title, /Dual Fan/);
  // Default ZIP cookie/fulfillment estimate and legacy pickup outofstock summary do not invalidate product offer.
  assert.equal(row.price, '461.29');
});

test('Staples enforces the single local MPN tuple and full model display spelling', async () => {
  const base = await loadUsFixture('staples');
  // Correcting structured/model spellings to the approved hyphenated one is accepted.
  let corrected = mutateJsonLd(base, (value) => {
    firstJsonLdProduct(value)['mpn'] = 'VCG50608DFXPB1-O';
  });
  corrected = mutateNextData(corrected, (parsed) => {
    const state = nextDataStaplesState(parsed);
    state.product['manufacturerPartNumber'] = 'VCG50608DFXPB1-O';
    state.activeProduct['model'] = 'VCG50608DFXPB1-O';
  });
  const correctedPage = adapter.decode(usScope('staples'), usCapture('staples', corrected));
  assert.deepEqual(correctedPage.issues, []);
  assert.equal(correctedPage.rows[0]?.mpn, 'VCG50608DFXPB1-O');

  expectRejected(
    mutateJsonLd(base, (value) => {
      firstJsonLdProduct(value)['mpn'] = 'VCG50608DFXPB10';
    }),
    'MPN_MISMATCH',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      firstJsonLdProduct(value)['mpn'] = 'VCG50608DFXPB1-O-OC';
    }),
    'MPN_MISMATCH',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).product['manufacturerPartNumber'] = 'VCG50608DFXPB10';
    }),
    'MPN_MISMATCH',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).activeProduct['model'] = 'VCG50608DFXPB1';
    }),
    'MPN_MISMATCH',
  );
  expectRejected(
    changeProductNames(base, (name) => name.replace('Black (VCG50608DFXPB1-O)', 'Black (VCG50608DFXPB10)')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    changeProductNames(base, (name) => name.replace('Black (VCG50608DFXPB1-O)', 'Black (VCG50608DFXPB1)')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
});

test('Staples rejects route, ID, sibling, seller and region substitutions', async () => {
  const html = await loadUsFixture('staples');
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { url: route.url.replace('product_24645449', 'product_24700734') });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { productId: '24700734' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { requestKey: 'product:24700734' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { status: 301 });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { finalUrl: route.url.replace('product_24645449', 'product_24700734') });
  expectRejected(
    replaceOnce(html, route.url, 'https://www.staples.com/swapped/product_24645449'),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    mutateJsonLd(html, (value) => {
      firstJsonLdProduct(value)['sku'] = '24700734';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateNextData(html, (parsed) => {
      nextDataStaplesState(parsed).item['itemID'] = '24700734';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateNextData(html, (parsed) => {
      nextDataStaplesState(parsed).product['partNumber'] = '24700734';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateNextData(html, (parsed) => {
      nextDataStaplesState(parsed).invItem['itemId'] = '24700734';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateNextData(html, (parsed) => {
      nextDataStaplesState(parsed).activeProduct['itemId'] = '24700734';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateJsonLd(html, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['url'] = '/swapped/product_24645449';
    }),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    mutateJsonLd(html, (value) => {
      const offer = jsonLdOffer(firstJsonLdProduct(value));
      (offer['seller'] as Record<string, unknown>)['name'] = 'Marketplace Merchant';
    }),
    'SELLER_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateJsonLd(html, (value) => {
      delete jsonLdOffer(firstJsonLdProduct(value))['seller'];
    }),
    'SELLER_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateNextData(html, (parsed) => {
      const props = parsed['props'] as Record<string, unknown>;
      const initial = props['initialStateOrStore'] as Record<string, unknown>;
      const skuState = initial['skuState'] as Record<string, unknown>;
      const skuData = skuState['skuData'] as Record<string, unknown>;
      const item = (skuData['items'] as Record<string, unknown>[])[0]!;
      (item['permissions'] as Record<string, unknown>)['is3PP'] = true;
    }),
    'SELLER_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateJsonLd(html, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['itemCondition'] = 'https://schema.org/UsedCondition';
    }),
    'CONDITION_UNKNOWN',
  );
  expectRejected(
    replaceOnce(html, '<html xml:lang="en-US" lang="en-US">', '<html xml:lang="en-GB" lang="en-GB">'),
    'REGION_EVIDENCE_UNVERIFIED',
  );
  expectRejected(
    replaceOnce(html, '| Staples</title>', '</title>'),
    'REGION_EVIDENCE_UNVERIFIED',
  );
  const wrongScope = adapter.decode(usScope('staples', { region: 'Москва' }), usCapture('staples', html));
  assertNoRow(wrongScope, 'REGION_MISMATCH');
});

test('Staples enforces current price agreement, expiry, tax/currency, terms and malformed amounts', async () => {
  const base = await loadUsFixture('staples');
  expectRejected(
    replaceOnce(base, '<div class="sticky-CTA-UX2__prod_price ">$461.29</div>', '<div class="sticky-CTA-UX2__prod_price ">$462.29</div>'),
    'PRICE_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, 'Final price is $461.29', 'Final price is $462.29'),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['price'] = 462.29;
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['priceCurrency'] = 'CAD';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).price['currency'] = 'CAD';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      const state = nextDataStaplesState(parsed);
      const item = state.item;
      const price = state.price;
      const priceItems = price['item'] as Record<string, unknown>[];
      const data = priceItems[0]!['data'] as Record<string, unknown>;
      const priceInfo = (data['priceInfo'] as Record<string, unknown>[])[0]!;
      priceInfo['finalPrice'] = 461.999;
      void item;
    }),
    'PRICE_INVALID',
  );
  expectRejected(
    replaceOnce(base, '<div class="sticky-CTA-UX2__prod_price ">$461.29</div>', '<div class="sticky-CTA-UX2__prod_price ">$4,61.29</div>'),
    'PRICE_INVALID',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).activeProduct['purchaseOption'] = 'SUBSCRIPTION';
    }),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).product['skuRestrictedByTier'] = true;
    }),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      const flags = nextDataStaplesState(parsed).product['flags'] as Record<string, unknown>;
      flags['seePriceInCart'] = true;
    }),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['priceValidUntil'] = '2026-12-19';
    }),
    'PRICE_EXPIRED',
  );
  // Date-only validity in the reviewed Eastern civil calendar: still valid late on Dec 20 ET
  // despite UTC already being Dec 21, and expired after midnight Dec 21 ET.
  const validBoundary = mutateJsonLd(base, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['priceValidUntil'] = '2026-12-21';
  });
  const stillValid = adapter.decode(
    usScope('staples'),
    usCapture('staples', validBoundary, {
      fetchedAt: '2026-12-21T03:00:00.000Z',
      verifiedAt: '2026-12-21T03:00:00.000Z',
    }),
  );
  assert.deepEqual(stillValid.issues, []);
  assert.equal(stillValid.rows.length, 1);
  const lateValid = adapter.decode(
    usScope('staples'),
    usCapture('staples', validBoundary, {
      fetchedAt: '2026-12-20T17:00:00.000Z',
      verifiedAt: '2026-12-21T03:00:00.000Z',
    }),
  );
  assert.deepEqual(lateValid.issues, []);
  const stillValidLateEasternDay = adapter.decode(
    usScope('staples'),
    usCapture('staples', validBoundary, {
      fetchedAt: '2026-12-22T04:59:00.000Z',
      verifiedAt: '2026-12-22T04:59:00.000Z',
    }),
  );
  assert.deepEqual(stillValidLateEasternDay.issues, []);
  const expiredAfterEasternDate = adapter.decode(
    usScope('staples'),
    usCapture('staples', validBoundary, {
      fetchedAt: '2026-12-22T05:30:00.000Z',
      verifiedAt: '2026-12-22T05:30:00.000Z',
    }),
  );
  assertNoRow(expiredAfterEasternDate, 'PRICE_EXPIRED');
});

test('Staples rejects ZIP/location-scoped price or stock and pickup-only states while preserving product delivery', async () => {
  const base = await loadUsFixture('staples');
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).activeProduct['storeId'] = '01701';
    }),
    'LOCATION_SCOPED_PRICE',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      const state = nextDataStaplesState(parsed);
      const priceItems = state.price['item'] as Record<string, unknown>[];
      const data = priceItems[0]!['data'] as Record<string, unknown>;
      const priceInfo = (data['priceInfo'] as Record<string, unknown>[])[0]!;
      priceInfo['priceType'] = 'STORE';
    }),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).price['channelId'] = 'STORE';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  // Delivery disabled/backordered or fulfillment-center replaced by store-only location cannot qualify.
  expectRejected(
    mutateNextData(base, (parsed) => {
      const state = nextDataStaplesState(parsed);
      (state.invItem['delivery'] as Record<string, unknown>)['onBackOrder'] = true;
      const options = state.invItem['fulfillmentOptions'] as Record<string, unknown>[];
      options[0]!['onBackOrder'] = true;
      state.invItem['STDShippingAvailable'] = false;
    }),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      const state = nextDataStaplesState(parsed);
      const delivery = state.invItem['delivery'] as Record<string, unknown>;
      const locations = delivery['locations'] as Record<string, Record<string, unknown>>;
      locations['839']!['locationType'] = 'STORE';
      locations['839']!['fulfillmentType'] = 'BOPIS';
      const options = state.invItem['fulfillmentOptions'] as Record<string, unknown>[];
      const optionLocations = options[0]!['locations'] as Record<string, Record<string, unknown>>;
      optionLocations['839']!['locationType'] = 'STORE';
    }),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, 'data-label="Delivered FREE">Delivered FREE<', 'data-label="Pickup only">Pickup only<'),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      nextDataStaplesState(parsed).invItem['productIsOutOfStock'] = true;
    }),
    'AVAILABILITY_CONFLICT',
  );

  // Explicit out and preorder states are non-shopping stock observations.
  let out = mutateJsonLd(base, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/OutOfStock';
  });
  out = mutateNextData(out, (parsed) => {
    const state = nextDataStaplesState(parsed);
    state.invItem['productIsOutOfStock'] = true;
    state.invItem['STDShippingAvailable'] = false;
    const flags = state.product['flags'] as Record<string, unknown>;
    flags['manualOutOfStock'] = true;
    const options = state.invItem['fulfillmentOptions'] as Record<string, unknown>[];
    options[0]!['onBackOrder'] = true;
    (state.invItem['delivery'] as Record<string, unknown>)['onBackOrder'] = true;
  });
  const outPage = adapter.decode(usScope('staples'), usCapture('staples', out));
  assert.deepEqual(outPage.issues, []);
  assert.equal(outPage.rows[0]?.stock, 'out');
  assert.equal(outPage.rows[0]?.price, '461.29');
  assert.equal(outPage.rows[0]?.tax, 'unknown');

  let preorder = mutateJsonLd(base, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/PreOrder';
  });
  preorder = mutateNextData(preorder, (parsed) => {
    const state = nextDataStaplesState(parsed);
    const flags = state.product['flags'] as Record<string, unknown>;
    flags['preOrder'] = true;
    state.invItem['productIsOutOfStock'] = true;
  });
  const preorderPage = adapter.decode(usScope('staples'), usCapture('staples', preorder));
  assert.deepEqual(preorderPage.issues, []);
  assert.equal(preorderPage.rows[0]?.stock, 'preorder');

  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/BackOrder';
    }),
    'AVAILABILITY_UNKNOWN',
  );
});

test('Staples rejects contradictory TUF-style GDDR data, accessory variants and missing suffix', async () => {
  const base = await loadUsFixture('staples');
  expectRejected(
    changeProductNames(base, (name) => name.replace('PCIe 5.0 8GB GDDR7 Gaming', 'PCI Express 4.0 8GB GDDR6 Gaming')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    mutateNextData(base, (parsed) => {
      const attrs = nextDataStaplesState(parsed).product['productAttributes'] as Array<Record<string, unknown>>;
      const memory = attrs.find((entry) => entry['name'] === 'Memory Technology');
      assert.ok(memory);
      memory['value'] = 'GDDR6';
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      const product = firstJsonLdProduct(value);
      const attrs = product['additionalProperty'] as Array<Record<string, unknown>>;
      const host = attrs.find((entry) => entry['name'] === 'Host Interface');
      assert.ok(host);
      host['value'] = 'PCI EXPRESS 4.0';
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    changeProductNames(base, (name) => name.replace('RTX 5060 OC Dual Fan PCIe 5.0', 'RTX 5060 Ti OC Dual Fan PCIe 5.0')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    changeProductNames(base, (name) => name.replace('OC Dual Fan', 'Dual Fan')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    changeProductNames(base, (name) => name.replace('OC Dual Fan PCIe 5.0 8GB GDDR7 Gaming Graphics Card', 'Cooling Fan Accessory for Graphics Card')),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
});

test('Staples allows identical repeated main Offer and rejects conflicting repeated facts or recommendation-only pages', async () => {
  const base = appendRecommendation(await loadUsFixture('staples'));
  const page = adapter.decode(usScope('staples'), usCapture('staples', base));
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0]?.price, '461.29');

  // Duplicate the main Product JSON-LD entry identically; recommendation remains unrelated.
  const repeated = mutateJsonLd(base, (value) => {
    if (!Array.isArray(value)) return;
    const product = firstJsonLdProduct(value);
    value.push(JSON.parse(JSON.stringify(product)) as unknown);
  });
  const repeatedPage = adapter.decode(usScope('staples'), usCapture('staples', repeated));
  assert.deepEqual(repeatedPage.issues, []);
  assert.equal(repeatedPage.rows.length, 1);

  const conflict = mutateJsonLd(repeated, (value) => {
    if (!Array.isArray(value)) return;
    const products = value.filter(
      (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>)['@type'] === 'Product' && (entry as Record<string, unknown>)['sku'] === '24645449',
    ) as Record<string, unknown>[];
    assert.equal(products.length, 2);
    jsonLdOffer(products[1]!)['price'] = 462.29;
  });
  expectRejected(conflict, 'AMBIGUOUS_OFFER');

  // Duplicated visible sticky witness identical is fine; a differing copy conflicts.
  const sticky = '<div class="sticky-CTA-UX2__prod_price ">$461.29</div>';
  const doubledSticky = replaceOnce(base, sticky, `${sticky}${sticky}`);
  const doubledStickyPage = adapter.decode(usScope('staples'), usCapture('staples', doubledSticky));
  assert.deepEqual(doubledStickyPage.issues, []);
  assert.equal(doubledStickyPage.rows.length, 1);
  expectRejected(
    replaceOnce(base, sticky, `${sticky}${sticky.replace('$461.29', '$462.29')}`),
    'PRICE_CONFLICT',
  );

  // Remove main JSON-LD Product leaving only the recommendation Product.
  const onlyRecommendation = mutateJsonLd(base, (value) => {
    if (!Array.isArray(value)) return;
    const index = value.findIndex((entry) => (entry as Record<string, unknown>)['@type'] === 'Product' && (entry as Record<string, unknown>)['sku'] === '24645449');
    assert.ok(index >= 0);
    value.splice(index, 1);
  });
  expectRejected(onlyRecommendation, 'NO_PRODUCT_JSONLD');
});
