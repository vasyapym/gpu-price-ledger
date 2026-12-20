import test from 'node:test';
import assert from 'node:assert/strict';
import { HsslAdapter } from '../src/sources/hssl/adapter.ts';
import {
  assertNoRow,
  bcAttributes,
  loadUsFixture,
  mutateBcData,
  replaceOnce,
  usCapture,
  usRequired,
  usRoute,
  usScope,
} from './helpers/us-fixtures.ts';

const adapter = new HsslAdapter();
const route = usRoute('hssl');

function expectRejected(html: string, code?: string, captureOverrides = {}, requiredOverrides = {}) {
  const page = adapter.decodeRequired(
    usScope('hssl'),
    usCapture('hssl', html, captureOverrides),
    usRequired('hssl', requiredOverrides),
  );
  assertNoRow(page, code);
  return page;
}

const AVAILABILITY_META = '<meta itemprop="availability" content="http://schema.org/InStock">';
const CONDITION_META = '<meta itemprop="itemCondition" content="http://schema.org/NewCondition">';
const MAIN_IN_STOCK_ICON = '<div class="icon--textmain">In Stock</div>';

test('HSSL decodes reconstructed positive fixture through saved and strict daily paths', async () => {
  const html = await loadUsFixture('hssl');
  const scope = usScope('hssl');
  const capture = usCapture('hssl', html);
  const required = usRequired('hssl');
  const saved = adapter.decode(scope, capture);
  const daily = adapter.decodeRequired(scope, capture, required);
  assert.deepEqual(saved.issues, []);
  assert.deepEqual(daily.issues, []);
  assert.deepEqual(saved.rows, daily.rows);
  assert.equal(saved.terminal, true);
  assert.equal(saved.rows.length, 1);
  const row = saved.rows[0]!;
  assert.equal(row.itemKey, 'HS-MSI-G506T-16V2CBP');
  assert.equal(typeof row.itemKey, 'string');
  assert.equal(row.listingKey, 'product:HS-MSI-G506T-16V2CBP');
  assert.equal(row.sellerKey, 'hssl');
  assert.equal(row.sellerName, 'HSSL Technologies');
  assert.equal(row.url, route.url);
  assert.equal(row.brand, 'MSI');
  assert.equal(row.mpn, 'G506T-16V2CBP');
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.tax, 'excluded');
  assert.equal(row.stock, 'in_stock');
  assert.equal(row.price, '967.88');
  assert.equal(row.currency, 'USD');
  assert.equal(row.shipping, null);
  assert.equal(row.regionEvidence, 'US-online');
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(row.attrs.sku, 'HS-MSI-G506T-16V2CBP');
  assert.equal(row.attrs.visibleSku, 'HS-MSI-G506T-16V2CBP');
  assert.equal(row.attrs.mpn, 'G506T-16V2CBP');
  assert.equal(row.attrs.upc, '824142445044');
  assert.equal(row.attrs.visibleCondition, 'New');
  assert.match(row.locator, /microdata/);
  // Header quote link, volume-pricing bullet and recommendation prices ($558.50/$1,550.95) are ignored.
  assert.equal(row.price, '967.88');
});

test('HSSL preserves the whole text SKU and exact MPN/UPC identity', async () => {
  const base = await loadUsFixture('hssl');
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['sku'] = 'XX-MSI-G506T-16V2CBP';
    }),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, '<b>SKU # HS-MSI-G506T-16V2CBP</b>', '<b>SKU # MSI-G506T-16V2CBP</b>'),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['mpn'] = 'HS-MSI-G506T-16V2CBP';
    }),
    'MPN_MISMATCH',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      delete bcAttributes(parsed)['mpn'];
    }),
    'MPN_MISSING',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['upc'] = '824142445045';
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  // Wrong whole SKU cannot be accepted by a suffix match.
  const wrongId = adapter.decodeRequired(
    usScope('hssl'),
    usCapture('hssl', base),
    usRequired('hssl', { productId: 'HS-MSI-G506T-16V2CBPX', key: 'product:HS-MSI-G506T-16V2CBPX' }),
  );
  assertNoRow(wrongId, 'PRODUCT_URL_MISMATCH');
});

test('HSSL rejects route, capture, canonical and regional context violations including no-slash redirects', async () => {
  const html = await loadUsFixture('hssl');
  const noSlash = route.url.replace(/\/$/, '');
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { url: noSlash });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { finalUrl: noSlash });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', {}, { url: noSlash });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { status: 301 });
  expectRejected(html, 'PRODUCT_URL_MISMATCH', { requestKey: 'product:21290716' });
  expectRejected(
    replaceOnce(html, route.url, 'https://hssl.us/swapped-product/'),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    replaceOnce(html, '<meta property="og:site_name" content="HSSL Technologies (NA)" />', '<meta property="og:site_name" content="HSSL Technologies (UK)" />'),
    'REGION_EVIDENCE_UNVERIFIED',
  );
  const wrongScope = adapter.decode(
    usScope('hssl', { region: 'North America' }),
    usCapture('hssl', html),
  );
  assertNoRow(wrongScope, 'REGION_MISMATCH');
});

test('HSSL rejects panel/quote restrictions, price conflicts, tax/currency changes and recommendation-only prices', async () => {
  const base = await loadUsFixture('hssl');
  // Recommendation price decoys are already present; hybrid changes in the main price block must fail.
  expectRejected(
    replaceOnce(base, '<span data-product-price-without-tax class="price price--withoutTax">$967.88</span>', '<span data-product-price-without-tax class="price price--withoutTax">$558.50</span>'),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, Record<string, unknown>>;
      price['without_tax']!['formatted'] = '$967.89';
    }),
    'PRICE_CONFLICT',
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
    replaceOnce(base, '<meta itemprop="valueAddedTaxIncluded" content="false">', '<meta itemprop="valueAddedTaxIncluded" content="true">'),
    'TAX_SEMANTICS_UNRESOLVED',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, Record<string, unknown>>;
      price['without_tax']!['currency'] = 'USD';
      price['without_tax']!['value'] = 0;
    }),
    'PRICE_INVALID',
  );
  expectRejected(
    mutateBcData(base, (parsed) => {
      const attrs = bcAttributes(parsed);
      const price = attrs['price'] as Record<string, Record<string, unknown>>;
      price['without_tax']!['currency'] = 'EUR';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  // Missing main microdata price cannot be rescued by a recommendation card.
  expectRejected(
    replaceOnce(base, '<meta itemprop="price" content="967.88">', ''),
    'PRICE_MISSING',
  );
  // Mandatory minimum quantity, quote-only form or account-only panel fail.
  expectRejected(
    replaceOnce(base, 'data-quantity-min="0" min="1"', 'data-quantity-min="2" min="2"'),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    replaceOnce(base, 'action="https://hssl.us/cart.php"', 'action="https://hssl.us/request-a-quote"'),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    replaceOnce(base, '<span>UPC: 824142445044</span>', '<span>UPC: 824142445044</span>\n<span>Members only pricing</span>'),
    'TERMS_NOT_REGULAR',
  );
  expectRejected(
    replaceOnce(base, '<div class="form-action">', '<div class="form-action"><a href="https://hssl.us/request-a-quote">Request A Quote</a>'),
    'TERMS_NOT_REGULAR',
  );
});

test('HSSL rejects condition/variant contradictions and handles explicit out/preorder stock', async () => {
  const base = await loadUsFixture('hssl');
  expectRejected(
    replaceOnce(base, '<b>Condition # New</b>', '<b>Condition # Used</b>'),
    'CONDITION_UNKNOWN',
  );
  expectRejected(
    replaceOnce(base, CONDITION_META, '<meta itemprop="itemCondition" content="http://schema.org/UsedCondition">'),
    'CONDITION_UNKNOWN',
  );
  expectRejected(
    replaceOnce(base, '16GB - GDDR7', '8GB - GDDR7'),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, 'RTX 5060 Ti - PCI Express', 'RTX 5060 - PCI Express'),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, '16GB - GDDR7', '16GB - GDDR6'),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  // State false / displayed out contradicting positive structured availability.
  expectRejected(
    mutateBcData(base, (parsed) => {
      bcAttributes(parsed)['instock'] = false;
    }),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, AVAILABILITY_META, '<meta itemprop="availability" content="http://schema.org/OutOfStock">'),
    undefined,
  );
  expectRejected(
    replaceOnce(base, MAIN_IN_STOCK_ICON, '<div class="icon--textmain">Out of Stock</div>'),
    undefined,
  );

  // Explicit out branch keeps the verified product and price but marks non-shopping stock.
  let out = replaceOnce(base, AVAILABILITY_META, '<meta itemprop="availability" content="http://schema.org/OutOfStock">');
  out = replaceOnce(out, MAIN_IN_STOCK_ICON, '<div class="icon--textmain">Out of Stock</div>');
  out = mutateBcData(out, (parsed) => {
    const attrs = bcAttributes(parsed);
    attrs['instock'] = false;
    attrs['purchasable'] = false;
    attrs['stock'] = 0;
  });
  const outPage = adapter.decode(usScope('hssl'), usCapture('hssl', out));
  assert.deepEqual(outPage.issues, []);
  assert.equal(outPage.rows[0]?.stock, 'out');
  assert.equal(outPage.rows[0]?.price, '967.88');
  assert.equal(outPage.rows[0]?.condition, 'new');

  // Explicit preorder branch.
  let preorder = replaceOnce(base, AVAILABILITY_META, '<meta itemprop="availability" content="http://schema.org/PreOrder">');
  preorder = replaceOnce(preorder, MAIN_IN_STOCK_ICON, '<div class="icon--textmain">Pre-order</div>');
  preorder = mutateBcData(preorder, (parsed) => {
    const attrs = bcAttributes(parsed);
    attrs['instock'] = false;
    attrs['purchasable'] = false;
  });
  const preorderPage = adapter.decode(usScope('hssl'), usCapture('hssl', preorder));
  assert.deepEqual(preorderPage.issues, []);
  assert.equal(preorderPage.rows[0]?.stock, 'preorder');
  assert.equal(preorderPage.rows[0]?.price, '967.88');

  // Backorder is not fabricated as preorder/out.
  expectRejected(
    replaceOnce(base, AVAILABILITY_META, '<meta itemprop="availability" content="http://schema.org/BackOrder">'),
    'AVAILABILITY_UNKNOWN',
  );
});

test('HSSL allows identical repeated main authority and rejects conflicting repeated amounts', async () => {
  const base = await loadUsFixture('hssl');
  const bcScript = /<script type="text\/javascript">\s*var BCData = [\s\S]*?<\/script>/.exec(base)?.[0];
  assert.ok(bcScript);
  const repeatedBc = adapter.decode(
    usScope('hssl'),
    usCapture('hssl', replaceOnce(base, bcScript, `${bcScript}${bcScript}`)),
  );
  assert.deepEqual(repeatedBc.issues, []);
  assert.equal(repeatedBc.rows.length, 1);
  const conflictingBc = replaceOnce(base, bcScript, `${bcScript}${bcScript.replace('"instock":true', '"instock":false')}`);
  expectRejected(conflictingBc, 'AMBIGUOUS_MAIN_AUTHORITY');

  // Duplicating the main visible price span identically stays one authority; changing it conflicts.
  const priceSpan = '<span data-product-price-without-tax class="price price--withoutTax">$967.88</span>';
  const duplicatedSpan = replaceOnce(base, priceSpan, `${priceSpan}${priceSpan}`);
  const repeatedSpanPage = adapter.decode(usScope('hssl'), usCapture('hssl', duplicatedSpan));
  assert.deepEqual(repeatedSpanPage.issues, []);
  assert.equal(repeatedSpanPage.rows.length, 1);
  expectRejected(
    replaceOnce(base, priceSpan, `${priceSpan}${priceSpan.replace('$967.88', '$968.88')}`),
    'PRICE_CONFLICT',
  );

  // Duplicating the microdata Offer identically is allowed; one conflicting copy fails.
  const offerBlock = `<div class="price-section price-section--withoutTax" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
              <span data-product-price-without-tax class="price price--withoutTax">$967.88</span>
              <meta itemprop="availability" content="http://schema.org/InStock">
              <meta itemprop="itemCondition" content="http://schema.org/NewCondition">
              <div itemprop="priceSpecification" itemscope itemtype="http://schema.org/PriceSpecification">
                <meta itemprop="price" content="967.88">
                <meta itemprop="priceCurrency" content="USD">
                <meta itemprop="valueAddedTaxIncluded" content="false">
              </div>
            </div>`;
  assert.ok(base.includes(offerBlock));
  const repeatedOffer = replaceOnce(base, offerBlock, `${offerBlock}${offerBlock}`);
  const repeatedOfferPage = adapter.decode(usScope('hssl'), usCapture('hssl', repeatedOffer));
  assert.deepEqual(repeatedOfferPage.issues, []);
  assert.equal(repeatedOfferPage.rows.length, 1);
  expectRejected(
    replaceOnce(base, offerBlock, `${offerBlock}${offerBlock.replace('content="967.88"', 'content="968.88"')}`),
    'AMBIGUOUS_OFFER',
  );
});
