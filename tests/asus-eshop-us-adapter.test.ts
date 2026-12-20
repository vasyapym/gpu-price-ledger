import test from 'node:test';
import assert from 'node:assert/strict';
import { AsusEshopUsAdapter } from '../src/sources/asus-eshop-us/adapter.ts';
import {
  assertNoRow,
  firstJsonLdProduct,
  jsonLdOffer,
  loadUsFixture,
  magentoProviderData,
  mutateJsonLd,
  mutateMagentoInit,
  replaceAllText,
  replaceOnce,
  usCapture,
  usRequired,
  usRoute,
  usScope,
} from './helpers/us-fixtures.ts';

const adapter = new AsusEshopUsAdapter();
const route = usRoute('asus-eshop-us');

function expectRejected(html: string, code?: string, captureOverrides = {}, requiredOverrides = {}) {
  const page = adapter.decodeRequired(
    usScope('asus-eshop-us'),
    usCapture('asus-eshop-us', html, captureOverrides),
    usRequired('asus-eshop-us', requiredOverrides),
  );
  assertNoRow(page, code);
  return page;
}

function mutateProviderItem(
  html: string,
  mutate: (item: Record<string, unknown>, data: Record<string, unknown>) => void,
): string {
  return mutateMagentoInit(html, (value) => {
    const star = value['*'];
    if (!star || typeof star !== 'object' || Array.isArray(star)) return;
    const provider = (star as Record<string, unknown>)['Magento_Catalog/js/product/view/provider'];
    if (!provider || typeof provider !== 'object') return;
    const data = (provider as Record<string, unknown>)['data'];
    if (!data || typeof data !== 'object') return;
    const items = (data as Record<string, unknown>)['items'];
    if (!items || typeof items !== 'object') return;
    const item = (items as Record<string, unknown>)['38884'];
    if (item && typeof item === 'object') {
      mutate(item as Record<string, unknown>, data as Record<string, unknown>);
    }
  });
}

function setOffer(html: string, mutate: (offer: Record<string, unknown>) => void): string {
  return mutateJsonLd(html, (value) => {
    mutate(jsonLdOffer(firstJsonLdProduct(value)));
  });
}

function setProduct(html: string, mutate: (product: Record<string, unknown>) => void): string {
  return mutateJsonLd(html, (value) => {
    mutate(firstJsonLdProduct(value));
  });
}

function doubleJsonLdProductScript(html: string): string {
  const match = /<script type="application\/ld\+json">[\s\S]*?<\/script>/.exec(html);
  assert.ok(match);
  return html.replace(match[0], `${match[0]}${match[0]}`);
}

function appendRecommendation(html: string): string {
  const recommendation = `<script type="application/ld+json">{"@context":"https://schema.org/","@type":"Product","@id":"https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html","name":"ASUS Dual GeForce RTX™ 5060 Ti 8GB GDDR7 OC Edition","sku":"90YV0MP2-MVAA00","brand":{"@type":"Brand","name":"ASUS"},"offers":{"@type":"Offer","url":"https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html","priceCurrency":"USD","price":569.99,"availability":"https://schema.org/OutOfStock"}}</script>`;
  return replaceOnce(html, '</head>', `${recommendation}</head>`);
}

function makeOutHtml(base: string, options: { keepForm?: boolean } = {}): string {
  let out = setOffer(base, (offer) => {
    offer['availability'] = 'https://schema.org/OutOfStock';
  });
  out = mutateProviderItem(out, (item) => {
    item['is_available'] = false;
  });
  if (options.keepForm) {
    out = out.replace(/<div class="box-tocart">[\s\S]*?<\/form>/, '</form>');
  } else {
    out = out.replace(/<div class="product-add-form">[\s\S]*?<\/form>\s*<\/div>/, '<div class="product-add-form"></div>');
  }
  out = replaceOnce(
    out,
    '<div class="product-add-form">',
    '<div class="product alert stock"><a class="action alert" href="https://eshop.asus.com/us/productalert/add/stock/product_id/38884/" title="Notify me">Notify me</a><div id="state_tip">Out of stock</div></div><div class="product-add-form">',
  );
  return out;
}

test('ASUS eShop USA decodes reconstructed positive fixture through saved and strict daily paths', async () => {
  const html = await loadUsFixture('asus-eshop-us');
  const scope = usScope('asus-eshop-us');
  const capture = usCapture('asus-eshop-us', html);
  const required = usRequired('asus-eshop-us');
  const saved = adapter.decode(scope, capture);
  const daily = adapter.decodeRequired(scope, capture, required);
  assert.deepEqual(saved.issues, []);
  assert.deepEqual(daily.issues, []);
  assert.deepEqual(saved.rows, daily.rows);
  assert.equal(saved.terminal, true);
  assert.equal(saved.rows.length, 1);
  const row = saved.rows[0]!;
  assert.equal(row.itemKey, '38884');
  assert.equal(row.listingKey, 'product:38884');
  assert.equal(row.sellerKey, 'asus-eshop-us');
  assert.equal(row.sellerName, 'ASUS eShop USA');
  assert.equal(row.url, route.url);
  assert.equal(row.brand, 'ASUS');
  assert.equal(row.mpn, 'PRIME-RTX5060-O8G');
  assert.equal(row.condition, 'new');
  assert.equal(row.terms, 'regular');
  assert.equal(row.tax, 'unknown');
  assert.equal(row.stock, 'in_stock');
  assert.equal(row.price, '539.99');
  assert.equal(row.currency, 'USD');
  assert.equal(row.shipping, null);
  assert.equal(row.regionEvidence, 'US-online');
  assert.equal(row.attrs.regionStatus, 'verified');
  assert.equal(row.attrs.salesModel, 'PRIME-RTX5060-O8G');
  assert.equal(row.attrs.manufacturerPartNumber, '90YV0N10-MVAA00');
  assert.equal(row.attrs.jsonLdSku, '90YV0N10-MVAA00');
  assert.equal(row.attrs.formInitialization, 'disabled_initialization_branch');
  assert.match(row.title, /PRIME.*5060/);
  // Navigation link to separately labeled Refurbished Outlet is not an item-specific condition.
  assert.doesNotMatch(JSON.stringify(row.attrs), /refurbished-outlet/i);
});

test('ASUS enforces sales model, manufacturer part number, product ID and route binding', async () => {
  const base = await loadUsFixture('asus-eshop-us');
  // Approved JSON-LD mpn when present may name the exact sales model or exact part number.
  const withSalesMpn = setProduct(base, (product) => {
    product['mpn'] = 'PRIME-RTX5060-O8G';
  });
  assert.deepEqual(adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', withSalesMpn)).issues, []);
  const withPartMpn = setProduct(base, (product) => {
    product['mpn'] = '90YV0N10-MVAA00';
  });
  assert.deepEqual(adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', withPartMpn)).issues, []);
  expectRejected(
    setProduct(base, (product) => {
      product['mpn'] = '90YV0N10-MVAA01';
    }),
    'MPN_MISMATCH',
  );
  // Missing or wrong visible sales model.
  expectRejected(
    replaceOnce(base, '<div class="value" itemprop="sales_model_name">PRIME-RTX5060-O8G</div>', '<div class="value" itemprop="sales_model_name"></div>'),
    'MPN_MISSING',
  );
  expectRejected(
    replaceOnce(base, '<div class="value" itemprop="sales_model_name">PRIME-RTX5060-O8G</div>', '<div class="value" itemprop="sales_model_name">PRIME-RTX5060TI-O8G</div>'),
    'MPN_MISMATCH',
  );
  // Wrong regional part number in visible field and JSON-LD sku.
  expectRejected(
    replaceOnce(base, '<div class="value" itemprop="part_number">90YV0N10-MVAA00</div>', '<div class="value" itemprop="part_number">90YV0N10-MVAA01</div>'),
    'MPN_MISMATCH',
  );
  expectRejected(
    setProduct(base, (product) => {
      product['sku'] = '90YV0N10-MVAA01';
    }),
    'PRODUCT_MISMATCH',
  );
  // Wrong product / form IDs.
  expectRejected(
    replaceOnce(base, '<input type="hidden" name="product" value="38884" />', '<input type="hidden" name="product" value="38272" />'),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, '<input type="hidden" name="item" value="38884" />', '<input type="hidden" name="item" value="38272" />'),
    'PRODUCT_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, 'data-product-sku="90YV0N10-MVAA00"', 'data-product-sku="90YV0MP2-MVAA00"'),
    'MPN_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, 'action="https://eshop.asus.com/us/checkout/cart/add/uenc/UENC/product/38884/"', 'action="https://eshop.asus.com/us/checkout/cart/add/uenc/UENC/product/38272/"'),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, 'data-product-id="38884"', 'data-product-id="38272"'),
    'PRODUCT_MISMATCH',
  );
  // Wrong sibling key in provider, tested by replacing the item key.
  const wrongProviderKey = replaceOnce(
    base,
    '"items":{"38884":',
    '"items":{"38272":',
  );
  expectRejected(wrongProviderKey, 'PRODUCT_MISMATCH');
  // Wrong form ID made consistent with product field from another product is still rejected.
  const allWrongFormId = replaceAllText(base, '38884', '38272');
  expectRejected(allWrongFormId, undefined);

  // Route/request/capture/canonical/context substitutions.
  expectRejected(base, 'PRODUCT_URL_MISMATCH', {}, { url: 'https://eshop.asus.com/us/swapped.html' });
  expectRejected(base, 'PRODUCT_URL_MISMATCH', {}, { productId: '38885' });
  expectRejected(base, 'PRODUCT_URL_MISMATCH', { requestKey: 'product:38885' });
  expectRejected(base, 'PRODUCT_URL_MISMATCH', { status: 301 });
  expectRejected(base, 'PRODUCT_URL_MISMATCH', { finalUrl: 'https://eshop.asus.com/us/swapped.html' });
  expectRejected(
    replaceOnce(base, route.url, 'https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html'),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['url'] = 'https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html';
    }),
    'PRODUCT_URL_MISMATCH',
  );
  expectRejected(
    replaceOnce(base, '<meta property="og:site_name" content="ASUS eShop USA" />', '<meta property="og:site_name" content="ASUS eShop Europe" />'),
    'REGION_EVIDENCE_UNVERIFIED',
  );
  expectRejected(replaceOnce(base, '<html lang="en">', '<html lang="de">'), 'REGION_EVIDENCE_UNVERIFIED');
  const wrongScope = adapter.decode(usScope('asus-eshop-us', { region: 'US' }), usCapture('asus-eshop-us', base));
  assertNoRow(wrongScope, 'REGION_MISMATCH');
});

test('ASUS authorizes only the reviewed disabled-button initialization branch and rejects unorderable variants', async () => {
  const base = await loadUsFixture('asus-eshop-us');
  // Enabled button in the same unambiguous initialization branch is acceptable.
  const enabled = replaceOnce(base, 'id="product-addtocart-button" disabled', 'id="product-addtocart-button"');
  const enabledPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', enabled));
  assert.deepEqual(enabledPage.issues, []);
  assert.equal(enabledPage.rows[0]?.attrs.formInitialization, 'enabled_initialization_branch');

  // Disabled outside the recognized branch: missing validation binding, generic sitewide binding,
  // missing qty validation, unresolved option, purchase lock or inquiry/CTO flags.
  expectRejected(
    replaceOnce(base, '<script type="text/x-magento-init">\n{"#product_addtocart_form":{"Magento_Catalog/js/validate-product":{}}}\n</script>', ''),
    'DISABLED_BUTTON_UNRECOGNIZED',
  );
  expectRejected(
    replaceOnce(base, '{"#product_addtocart_form":{"Magento_Catalog/js/validate-product":{}}}', '{"*":{"Magento_Catalog/js/validate-product":{}}}'),
    'DISABLED_BUTTON_UNRECOGNIZED',
  );
  expectRejected(
    replaceOnce(base, ' data-validate=\'{"required-number":true,"validate-item-quantity":{"maxAllowed":10000}}\'', ''),
    'DISABLED_BUTTON_UNRECOGNIZED',
  );
  expectRejected(
    replaceOnce(base, '<input type="hidden" name="selected_configurable_option" value="" />', '<input type="hidden" name="selected_configurable_option" value="123" />'),
    'PURCHASE_FORM_UNRECOGNIZED',
  );
  expectRejected(
    replaceOnce(
      base,
      '<div class="box-tocart">',
      '<div class="box-tocart"><select name="super_attribute[1]" required><option value="">Choose</option></select>',
    ),
    'PURCHASE_FORM_UNRECOGNIZED',
  );
  expectRejected(
    replaceOnce(base, '<div class="purchase-limitation" tabindex="0" role="region" aria-atomic="true"></div>', '<div class="purchase-limitation" tabindex="0" role="region" aria-atomic="true">Limit 1 per business account</div>'),
    'PURCHASE_RESTRICTED',
  );
  expectRejected(
    replaceOnce(base, 'data-inquiry-available="0"', 'data-inquiry-available="1"'),
    'PURCHASE_RESTRICTED',
  );
  expectRejected(
    replaceOnce(base, 'data-is-cto="0"', 'data-is-cto="1"'),
    'PURCHASE_RESTRICTED',
  );
  expectRejected(
    replaceOnce(base, 'id="product-addtocart-button" disabled><span>Add to Cart</span></button>', ''),
    'PURCHASE_BRANCH_MISSING',
  );
  // Enabled button but missing validation branch still fails.
  expectRejected(
    replaceOnce(
      replaceOnce(base, 'id="product-addtocart-button" disabled', 'id="product-addtocart-button"'),
      '<script type="text/x-magento-init">\n{"#product_addtocart_form":{"Magento_Catalog/js/validate-product":{}}}\n</script>',
      '',
    ),
    'DISABLED_BUTTON_UNRECOGNIZED',
  );
});

test('ASUS enforces Magento final_price/Offer agreement, range/minimal traps, currency and validity', async () => {
  const base = await loadUsFixture('asus-eshop-us');
  // Numeric versus string structured equality is accepted.
  let textPrice = setOffer(base, (offer) => {
    offer['price'] = '539.99';
  });
  textPrice = mutateProviderItem(textPrice, (item) => {
    const priceInfo = item['price_info'] as Record<string, unknown>;
    priceInfo['final_price'] = '539.99';
  });
  const textPricePage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', textPrice));
  assert.deepEqual(textPricePage.issues, []);
  assert.equal(textPricePage.rows[0]?.price, '539.99');

  expectRejected(
    setOffer(base, (offer) => {
      offer['price'] = 549.99;
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const priceInfo = item['price_info'] as Record<string, unknown>;
      priceInfo['final_price'] = 540.99;
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const priceInfo = item['price_info'] as Record<string, unknown>;
      priceInfo['minimal_price'] = 499.99;
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const priceInfo = item['price_info'] as Record<string, unknown>;
      priceInfo['minimal_regular_price'] = 499.99;
      const formatted = priceInfo['formatted_prices'] as Record<string, unknown>;
      formatted['minimal_price'] = '<span class="price">$499.99</span>';
    }),
    undefined,
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const priceInfo = item['price_info'] as Record<string, unknown>;
      priceInfo['regular_price'] = 499.99;
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const data = item;
      const priceInfo = data['price_info'] as Record<string, unknown>;
      const formatted = priceInfo['formatted_prices'] as Record<string, unknown>;
      formatted['final_price'] = '<span class="price">$540.99</span>';
    }),
    'PRICE_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, '"currency":"USD"', '"currency":"EUR"'),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['priceCurrency'] = 'EUR';
    }),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    replaceOnce(base, '$539.99</span>",', '$5,39.99</span>",'),
    'PRICE_INVALID',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      const priceInfo = item['price_info'] as Record<string, unknown>;
      priceInfo['final_price'] = 539.999;
    }),
    'PRICE_INVALID',
  );
  expectRejected(
    replaceOnce(
      base,
      '<div class="price-box price-final_price" data-role="priceBox" data-product-id="38884" data-price-box="product-id-38884"></div>',
      '<div class="price-box price-final_price" data-role="priceBox" data-product-id="38884" data-price-box="product-id-38884"><span class="price">$549.99</span></div>',
    ),
    'PRICE_CONFLICT',
  );
  expectRejected(
    replaceOnce(
      base,
      '<div class="price-box price-final_price" data-role="priceBox" data-product-id="38884" data-price-box="product-id-38884"></div>',
      '<div class="price-box price-final_price" data-role="priceBox" data-product-id="38884" data-price-box="product-id-38884"><span class="price-from">$500.00</span></div>',
    ),
    'PRICE_SEMANTICS_CHANGED',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['priceValidUntil'] = '2026-12-19';
    }),
    'PRICE_EXPIRED',
  );
});

test('ASUS enforces new-retail lane, seller and explicit out/preorder stock branches', async () => {
  const base = await loadUsFixture('asus-eshop-us');
  expectRejected(
    replaceOnce(base, '<span class="copilot-integrity">ASUS PRIME GeForce RTX™ 5060 8GB GDDR7 OC Edition</span>', '<span class="copilot-integrity">ASUS PRIME GeForce RTX™ 5060 8GB GDDR7 OC Edition — Refurbished</span>'),
    'CONDITION_UNKNOWN',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['itemCondition'] = 'https://schema.org/UsedCondition';
    }),
    'CONDITION_UNKNOWN',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['seller'] = { '@type': 'Organization', name: 'Third Party Merchant' };
    }),
    'SELLER_SEMANTICS_CHANGED',
  );
  expectRejected(
    setProduct(base, (product) => {
      product['brand'] = { '@type': 'Brand', name: 'MSI' };
    }),
    'IDENTITY_EVIDENCE_CONFLICT',
  );
  // Notify me / out text plus affirmative InStock is a conflict, never a fabricated out row.
  expectRejected(
    replaceOnce(
      base,
      '<div class="product-add-form">',
      '<div class="product alert stock"><a class="action alert" href="https://eshop.asus.com/us/productalert/add/stock/product_id/38884/" title="Notify me">Notify me</a></div><div class="product-add-form">',
    ),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    replaceOnce(base, 'id="product-addtocart-button" disabled><span>Add to Cart</span></button>\n            <div id="state_tip" tabindex="0" role="region" aria-atomic="true"></div>', 'id="product-addtocart-button" disabled><span>Add to Cart</span></button>\n            <div id="state_tip" tabindex="0" role="region" aria-atomic="true">Out of stock</div>'),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    mutateProviderItem(base, (item) => {
      item['is_available'] = false;
    }),
    'AVAILABILITY_CONFLICT',
  );
  expectRejected(
    setOffer(base, (offer) => {
      offer['availability'] = 'https://schema.org/BackOrder';
    }),
    'AVAILABILITY_UNKNOWN',
  );

  // Genuine negative branch with hidden-only form and with no form: out regardless of visible price.
  const outWithForm = makeOutHtml(base, { keepForm: true });
  const outFormPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', outWithForm));
  assert.deepEqual(outFormPage.issues, []);
  assert.equal(outFormPage.rows[0]?.stock, 'out');
  assert.equal(outFormPage.rows[0]?.price, '539.99');
  assert.equal(outFormPage.rows[0]?.condition, 'new');
  assert.equal(outFormPage.rows[0]?.attrs.formInitialization, 'out_branch_no_purchase_branch');
  const outWithoutForm = makeOutHtml(base, { keepForm: false });
  const outNoFormPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', outWithoutForm));
  assert.deepEqual(outNoFormPage.issues, []);
  assert.equal(outNoFormPage.rows[0]?.stock, 'out');
  // Out branch whose independent ID witnesses point at the wrong sibling must fail, not become out.
  expectRejected(replaceAllText(outWithoutForm, '38884', '38272'), 'PRODUCT_MISMATCH');
  // Out state with positive Add To Cart button is inconsistent.
  let outWithButton = setOffer(base, (offer) => {
    offer['availability'] = 'https://schema.org/OutOfStock';
  });
  outWithButton = mutateProviderItem(outWithButton, (item) => {
    item['is_available'] = false;
  });
  outWithButton = replaceOnce(
    outWithButton,
    '<div class="product-add-form">',
    '<div class="product alert stock"><div id="state_tip">Out of stock</div></div><div class="product-add-form">',
  );
  expectRejected(outWithButton, 'AVAILABILITY_CONFLICT');

  // Explicit preorder branch is non-shopping preorder stock.
  let preorder = setOffer(base, (offer) => {
    offer['availability'] = 'https://schema.org/PreOrder';
  });
  preorder = replaceOnce(
    preorder,
    '<div class="product-add-form">',
    '<div class="product alert stock"><div id="state_tip">Pre-order</div></div><div class="product-add-form">',
  );
  const preorderPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', preorder));
  assert.deepEqual(preorderPage.issues, []);
  assert.equal(preorderPage.rows[0]?.stock, 'preorder');
});

test('ASUS allows identical repeated main authority and rejects conflicting repeated facts or recommendation-only pages', async () => {
  const base = appendRecommendation(await loadUsFixture('asus-eshop-us'));
  const page = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', base));
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0]?.price, '539.99');

  const repeated = doubleJsonLdProductScript(base);
  const repeatedPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', repeated));
  assert.deepEqual(repeatedPage.issues, []);
  assert.equal(repeatedPage.rows.length, 1);
  const conflictPrice = mutateJsonLd(repeated, (value, index) => {
    if (index === 1) jsonLdOffer(firstJsonLdProduct(value))['price'] = 540.99;
  });
  expectRejected(conflictPrice, 'AMBIGUOUS_OFFER');

  // Duplicated identical provider entry is the same authority; conflicting repetition fails.
  const providerScript = /<script type="text\/x-magento-init">\s*\{"\*":\{"Magento_Catalog\/js\/product\/view\/provider"[\s\S]*?<\/script>/.exec(base)?.[0];
  assert.ok(providerScript);
  const doubledProvider = replaceOnce(base, providerScript, `${providerScript}${providerScript}`);
  const doubledProviderPage = adapter.decode(usScope('asus-eshop-us'), usCapture('asus-eshop-us', doubledProvider));
  assert.deepEqual(doubledProviderPage.issues, []);
  assert.equal(doubledProviderPage.rows.length, 1);
  let providerMutationCount = 0;
  const conflictingProvider = mutateMagentoInit(doubledProvider, (value) => {
    const star = value['*'];
    if (!star || typeof star !== 'object' || Array.isArray(star)) return;
    const provider = (star as Record<string, unknown>)['Magento_Catalog/js/product/view/provider'];
    if (!provider || typeof provider !== 'object') return;
    providerMutationCount += 1;
    if (providerMutationCount !== 2) return;
    const data = (provider as Record<string, unknown>)['data'] as Record<string, unknown>;
    const items = data['items'] as Record<string, unknown>;
    const item = items['38884'] as Record<string, unknown>;
    const priceInfo = item['price_info'] as Record<string, unknown>;
    priceInfo['final_price'] = 540.99;
  });
  expectRejected(conflictingProvider, 'AMBIGUOUS_OFFER');

  // Recommendation-only JSON-LD Product cannot satisfy the missing main market Product.
  const scriptMatch = /<script type="application\/ld\+json">[\s\S]*?<\/script>/.exec(base)!;
  const onlyRecommendation = appendRecommendation(base).replace(scriptMatch[0], '');
  expectRejected(onlyRecommendation, 'NO_PRODUCT_JSONLD');
});
