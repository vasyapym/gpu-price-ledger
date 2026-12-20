import test from 'node:test';
import assert from 'node:assert/strict';
import { BeachAudioAdapter } from '../src/sources/beachaudio/adapter.ts';
import {
  assertNoRow,
  bcAttributes,
  firstJsonLdProduct,
  jsonLdOffer,
  loadUsFixture,
  mutateBcData,
  mutateJsonLd,
  replaceAllText,
  replaceOnce,
  usCapture,
  usRequired,
  usScope,
  usRoute,
} from './helpers/us-fixtures.ts';

const adapter = new BeachAudioAdapter();
const route = usRoute('beachaudio');

function expectRejected(html: string, code?: string, captureOverrides = {}, requiredOverrides = {}) {
  const page = adapter.decodeRequired(
    usScope('beachaudio'),
    usCapture('beachaudio', html, captureOverrides),
    usRequired('beachaudio', requiredOverrides),
  );
  assertNoRow(page, code);
  return page;
}

function doubledProductScript(html: string): string {
  const match = /<script type="application\/ld\+json">[\s\S]*?<\/script>/.exec(html);
  assert.ok(match);
  return html.replace(match[0], `${match[0]}${match[0]}`);
}

function appendRecommendation(html: string): string {
  const recommendation = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"MSI GeForce RTX 5060 Ti 8GB","sku":"99990001","mpn":"OTHER-MPN","brand":{"@type":"Brand","name":"MSI"},"offers":{"@type":"Offer","priceCurrency":"USD","price":"411.11","itemCondition":"https://schema.org/NewCondition","availability":"https://schema.org/InStock","url":"https://www.beachaudio.com/recommendation-other/"}}</script>`;
  return replaceOnce(html, '</head>', `${recommendation}</head>`);
}

test('Beach Audio decodes reconstructed positive fixture through saved and strict daily paths', async () => {
  const html = await loadUsFixture('beachaudio');
  const scope = usScope('beachaudio');
  const capture = usCapture('beachaudio', html);
  const required = usRequired('beachaudio');
  const saved = adapter.decode(scope, capture);
  const daily = adapter.decodeRequired(scope, capture, required);
  assert.deepEqual(saved.issues, []);
  assert.deepEqual(daily.issues, []);
  assert.deepEqual(saved.rows, daily.rows);
  assert.equal(saved.terminal, true);
  assert.deepEqual(saved.next, []);
  assert.equal(saved.declaredTotal, undefined);
  assert.equal(saved.rows.length, 1);
  const row = saved.rows[0]!;
  assert.equal(row.itemKey, '21290716');
  assert.equal(typeof row.itemKey, 'string');
  assert.equal(row.listingKey, 'product:21290716');
  assert.equal(row.sellerKey, 'beachaudio');
  assert.equal(row.sellerName, 'Beach Audio');
  assert.equal(row.url, route.url);
  assert.equal(row.brand, 'MSI');
  assert.equal(row.mpn, 'G506T-16V2CBP');
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.tax, 'excluded');
  assert.equal(row.stock, 'in_stock');
  assert.equal(row.price, '962.02');
  assert.equal(row.currency, 'USD');
  assert.equal(row.shipping, null);
  assert.equal(row.regionEvidence, 'US-online');
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(row.attrs.specManufacturerPartNumber, 'G506T-16V2CBP');
  assert.equal(row.attrs.headerMpn, 'rtx5060ti16gventus2xocblackplus');
  assert.equal(row.attrs.jsonLdMpn, 'rtx5060ti16gventus2xocblackplus');
  assert.equal(row.attrs.upc, '824142445044');
  assert.match(row.title, /RTX 5060 Ti/);
  assert.match(row.locator, /BCData/);
  // The bulk tier ($945.22) and hidden MSRP never replace the current one-unit amount.
  assert.equal(row.price, '962.02');
});

test('Beach Audio accepts exact integer, one-decimal, grouped and numeric-versus-text amounts', async () => {
  const base = await loadUsFixture('beachaudio');
  // Grouped visible thousands + one-decimal structured number + two-decimal string agree.
  let grouped = mutateBcData(base, (parsed) => {
    const attrs = bcAttributes(parsed);
    const price = attrs['price'] as Record<string, Record<string, unknown>>;
    price['without_tax']!['value'] = 1039.5;
    price['without_tax']!['formatted'] = '$1,039.50';
  });
  grouped = mutateJsonLd(grouped, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['price'] = '1039.50';
  });
  grouped = replaceAllText(grouped, '$962.02', '$1,039.50');
  const groupedPage = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', grouped));
  assert.deepEqual(groupedPage.issues, []);
  assert.equal(groupedPage.rows[0]?.price, '1039.50');

  // Integer amount as structured number, string and bare dollar display is canonicalized as USD cents.
  let integer = mutateBcData(base, (parsed) => {
    const attrs = bcAttributes(parsed);
    const price = attrs['price'] as Record<string, Record<string, unknown>>;
    price['without_tax']!['value'] = 962;
    price['without_tax']!['formatted'] = '$962';
  });
  integer = mutateJsonLd(integer, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['price'] = 962;
  });
  integer = replaceAllText(integer, '$962.02', '$962');
  const integerPage = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', integer));
  assert.deepEqual(integerPage.issues, []);
  assert.equal(integerPage.rows[0]?.price, '962.00');

  // Excess precision or malformed grouping in the primary/current witnesses is rejected.
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['price'] = '962.999';
    }),
    'PRICE_INVALID',
  );
  expectRejected(
    replaceAllText(base, '$962.02', '$9,62.02'),
    'PRICE_INVALID',
  );
});

test('Beach Audio resolves the one descriptive MPN alias only with spec cell, exact UPC and SKU', async () => {
  const base = await loadUsFixture('beachaudio');
  // Correcting all MPN positions to the exact manufacturer number remains acceptable.
  let corrected = replaceOnce(
    base,
    'data-original-mpn="rtx5060ti16gventus2xocblackplus">rtx5060ti16gventus2xocblackplus<',
    'data-original-mpn="G506T-16V2CBP">G506T-16V2CBP<',
  );
  corrected = mutateBcData(corrected, (parsed) => {
    bcAttributes(parsed)['mpn'] = 'G506T-16V2CBP';
  });
  corrected = mutateJsonLd(corrected, (value) => {
    firstJsonLdProduct(value)['mpn'] = 'G506T-16V2CBP';
  });
  const correctedPage = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', corrected));
  assert.deepEqual(correctedPage.issues, []);
  assert.equal(correctedPage.rows[0]?.mpn, 'G506T-16V2CBP');

  expectRejected(
    replaceOnce(base, '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr>', ''),
    'MPN_MISSING',
  );
  expectRejected(
    replaceOnce(
      base,
      '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr>',
      '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBQ</td></tr>',
    ),
    'MPN_MISMATCH',
  );
  expectRejected(
    replaceOnce(
      base,
      '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr>',
      '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr><tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBQ</td></tr>',
    ),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  // Moving the spec row to a cross-sell table outside the main description fails.
  const moved = replaceOnce(
    base,
    '<tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr>',
    '',
  );
  expectRejected(
    replaceOnce(
      moved,
      '</main>',
      '<table class="cross-sell"><tr><td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td></tr></table></main>',
    ),
    'MPN_MISSING',
  );
  // Speculative second model alias in the descriptive positions fails.
  expectRejected(
    replaceOnce(base, '>rtx5060ti16gventus2xocblackplus<', '>rtx5060ti16gventus2xocblack<'),
    'MPN_MISMATCH',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      firstJsonLdProduct(value)['mpn'] = 'rtx5060ti16gventus2xocblackplus-oc';
    }),
    'MPN_MISMATCH',
  );
  // Missing manufacturer-number row cannot be rescued by descriptive string plus UPC.
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['upc'] = '824142445045';
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
});

test('Beach Audio rejects route, request, capture, canonical and context substitutions', async () => {
  const html = await loadUsFixture('beachaudio');
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { url: 'https://www.beachaudio.com/other-product/' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { productId: '21290717' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { mpn: 'G506T-16V2CBQ' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { requestKey: 'product:21290717' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { status: 301 });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { finalUrl: 'https://www.beachaudio.com/other-product/' });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { url: 'https://evil.example/msi-rtx5060ti16gventus2xocblackplus-vga-msi-rtx-5060-ti-16g-ventus-2x-oc-black-plus-r/' });
  const canonicalHtml = replaceOnce(
    html,
    '<link rel="canonical" href="https://www.beachaudio.com/msi-rtx5060ti16gventus2xocblackplus-vga-msi-rtx-5060-ti-16g-ventus-2x-oc-black-plus-r/" />',
    '<link rel="canonical" href="https://www.beachaudio.com/swapped-slug/" />',
  );
  expectRejected(canonicalHtml, 'PRODUCT_URL_MISMATCH');
  expectRejected(replaceOnce(html, '<meta property="og:site_name" content="Beach Audio" />', '<meta property="og:site_name" content="Beach Audio UK" />'), 'REGION_EVIDENCE_UNVERIFIED');
  expectRejected(replaceOnce(html, '<html lang="en">', '<html lang="fr">'), 'REGION_EVIDENCE_UNVERIFIED');
  // A country key or null scope region alone is not evidence; an unexpected region is rejected too.
  const wrongRegion = adapter.decode(usScope('beachaudio', { region: 'US' }), usCapture('beachaudio', html));
  assertNoRow(wrongRegion, 'REGION_MISMATCH');
  const wrongCountry = adapter.decode(usScope('beachaudio', { country: 'CA' }), usCapture('beachaudio', html));
  assertNoRow(wrongCountry, 'REGION_MISMATCH');
});

test('Beach Audio enforces price, tax, currency and stock rules and explicit out/preorder branches', async () => {
  const base = await loadUsFixture('beachaudio');
  // Conflicting visible main price (bulk or otherwise) fails rather than choosing a smaller amount.
  expectRejected(
    replaceOnce(base, '<span data-product-price-without-tax class="price price--withoutTax price--main">$962.02</span>', '<span data-product-price-without-tax class="price price--withoutTax price--main">$945.22</span>'),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['price'] = '962.03';
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['stock'] = 0;
    }),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, '<span data-product-stock>7</span>', '<span data-product-stock>8</span>'),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, Record<string, unknown>>;
      price['without_tax']!['currency'] = 'CAD';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, unknown>;
      price['with_tax'] = { formatted: '$1,050.00', value: 1050, currency: 'USD' };
    }),
    'TAX_SEMANTICS_UNRESOLVED',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, unknown>;
      price['with_tax'] = price['without_tax'];
      delete price['without_tax'];
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  // Undisclosed positive quantity is allowed when still explicitly in stock and purchasable.
  const undisclosed = mutateBcData(base, (parsed) => {
    const attrs = bcAttributes(parsed);
    attrs['stock'] = null;
    delete attrs['available_to_sell'];
    delete attrs['available_on_hand'];
  });
  const undisclosedPage = adapter.decode(
    usScope('beachaudio'),
    usCapture('beachaudio', replaceOnce(undisclosed, '<span data-product-stock>7</span>', '<span data-product-stock></span>')),
  );
  assert.deepEqual(undisclosedPage.issues, []);
  assert.equal(undisclosedPage.rows[0]?.stock, 'in_stock');

  // Supported explicit out branch shaped like the retained Beach negative page (no advertised amount).
  let out = mutateJsonLd(base, (value) => {
    const offer = jsonLdOffer(firstJsonLdProduct(value));
    offer['availability'] = 'https://schema.org/OutOfStock';
    offer['price'] = '';
  });
  out = mutateBcData(out, (parsed) => {
    const attrs = bcAttributes(parsed);
    attrs['instock'] = false;
    attrs['purchasable'] = false;
    attrs['stock'] = 0;
    attrs['stock_message'] = 'Out of stock';
    attrs['purchasing_message'] = 'The selected product combination is currently unavailable.';
    attrs['price'] = { price_range: [], retail_price_range: [] };
  });
  out = replaceAllText(out, '<span data-product-price-without-tax class="price price--withoutTax price--main">$962.02</span>', '');
  out = replaceOnce(
    out,
    'Usually ships the same or next business day. In stock at our CA warehouse.',
    'Out of stock',
  );
  out = replaceOnce(out, '<span data-product-stock>7</span>', '<span data-product-stock></span>');
  const outPage = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', out));
  assert.deepEqual(outPage.issues, []);
  assert.equal(outPage.rows[0]?.stock, 'out');
  assert.equal(outPage.rows[0]?.price, null);
  assert.equal(outPage.rows[0]?.currency, 'USD');
  assert.equal(outPage.rows[0]?.condition, 'new');

  // Explicit preorder is non-shopping stock, not in_stock.
  let preorder = mutateJsonLd(base, (value) => {
    jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/PreOrder';
  });
  preorder = mutateBcData(preorder, (parsed) => {
    const attrs = bcAttributes(parsed);
    attrs['instock'] = false;
    attrs['stock'] = 0;
  });
  preorder = replaceOnce(
    preorder,
    'Usually ships the same or next business day. In stock at our CA warehouse.',
    'Pre-order',
  );
  const preorderPage = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', preorder));
  assert.deepEqual(preorderPage.issues, []);
  assert.equal(preorderPage.rows[0]?.stock, 'preorder');
  assert.equal(preorderPage.rows[0]?.price, '962.02');

  // Conflicting out/positive state, unknown backorder and expired validity fail closed.
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/OutOfStock';
    }),
    undefined,
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/BackOrder';
    }),
    'AVAILABILITY_UNKNOWN',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['priceValidUntil'] = '2026-12-19';
    }),
    'PRICE_EXPIRED',
  );
});

test('Beach Audio allows identical repeated main authority and rejects conflicting repeated facts', async () => {
  const base = appendRecommendation(await loadUsFixture('beachaudio'));
  const repeated = doubledProductScript(base);
  const page = adapter.decode(usScope('beachaudio'), usCapture('beachaudio', repeated));
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0]?.price, '962.02');

  // Repeated BCData identical serialization is also the same main authority.
  const bcScript = /<script type="text\/javascript">\s*var BCData = [\s\S]*?<\/script>/.exec(base)?.[0];
  assert.ok(bcScript);
  const repeatedBc = adapter.decode(
    usScope('beachaudio'),
    usCapture('beachaudio', replaceOnce(base, bcScript, `${bcScript}${bcScript}`)),
  );
  assert.deepEqual(repeatedBc.issues, []);
  assert.equal(repeatedBc.rows.length, 1);

  // Changing one repeated current amount or availability assertion is a conflict.
  const conflictPrice = doubledProductScript(base);
  const changedPrice = mutateJsonLd(conflictPrice, (value, index) => {
    if (index === 1) jsonLdOffer(firstJsonLdProduct(value))['price'] = '963.02';
  });
  expectRejected(changedPrice, 'AMBIGUOUS_OFFER');
  const changedAvailability = mutateJsonLd(conflictPrice, (value, index) => {
    if (index === 1) jsonLdOffer(firstJsonLdProduct(value))['availability'] = 'https://schema.org/OutOfStock';
  });
  expectRejected(changedAvailability, 'AMBIGUOUS_OFFER');
  const secondBc = bcScript.replace('"stock":7', '"stock":8');
  expectRejected(
    replaceOnce(base, bcScript, `${bcScript}${secondBc}`),
    'AMBIGUOUS_MAIN_AUTHORITY',
  );
  // Repeated visible main price block changed is a conflict.
  const changedVisible = replaceOnce(
    base,
    '<div class="productView-stickyAddToCart">\n      <div class="productView-price">\n        <div class="price-section price-section--withoutTax">\n          <span data-product-price-without-tax class="price price--withoutTax price--main">$962.02</span>',
    '<div class="productView-stickyAddToCart">\n      <div class="productView-price">\n        <div class="price-section price-section--withoutTax">\n          <span data-product-price-without-tax class="price price--withoutTax price--main">$963.02</span>',
  );
  expectRejected(changedVisible, 'PRICE_CONFLICT');
});

test('Beach Audio rejects wrong variants, seller substitution, nonregular terms and missing authorities', async () => {
  const base = await loadUsFixture('beachaudio');
  expectRejected(replaceOnce(base, '16 GB GDDR7 - Black', '8 GB GDDR7 - Black'), 'IDENTITY_EVIDENCE_CONFLICT');
  expectRejected(
    mutateJsonLd(base, (value) => {
      const product = firstJsonLdProduct(value);
      product['name'] = 'MSI NVIDIA GeForce RTX 5060 Graphic Card - 16 GB GDDR7 - Black';
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, '<tr><td class="spec_item_label">Memory Technology</td><td class="spec_item_value">GDDR7</td></tr>', '<tr><td class="spec_item_label">Memory Technology</td><td class="spec_item_value">GDDR6</td></tr>'),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    mutateJsonLd(base, (value) => {
      jsonLdOffer(firstJsonLdProduct(value))['seller'] = { '@type': 'Organization', name: 'Marketplace Seller' };
    }),
    'SELLER_SEMANTICS_CHANGED',
  );
  expectRejected(
    replaceOnce(base, '<div class="productView-options productView-options--1col">', '<div class="productView-options productView-options--1col"><p>Members only pricing</p>'),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['call_for_price_message'] = 'Call for price';
    }),
    'TERMS_NOT_REGULAR',
  );
  // Missing main structured Offer but a recommendation offer elsewhere on the page cannot satisfy it.
  const noOffer = mutateJsonLd(base, (value) => {
    delete firstJsonLdProduct(value)['offers'];
  });
  expectRejected(noOffer, 'NO_OFFER_JSONLD');
  // Removing the main Product script while a related Product exists fails rather than picking the recommendation.
  const scriptMatch = /<script type="application\/ld\+json">[\s\S]*?<\/script>/.exec(base)!;
  const onlyRecommendation = appendRecommendation(base).replace(scriptMatch[0], '');
  expectRejected(onlyRecommendation, 'NO_PRODUCT_JSONLD');
});
