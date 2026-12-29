import test from 'node:test';
import assert from 'node:assert/strict';
import type { Capture, DailyRequiredRequest, SourceScope } from '../src/domain/adapter.ts';
import {
  jsonLdProduct,
  productPage,
  shownText,
  type ProductReading,
  type ReadProduct,
  type UsPage,
} from '../src/sources/product-page.ts';
import {
  findAll,
  hasClass,
  loadUsDom,
  tagName,
} from '../src/sources/us/html.ts';
import { parseUsdDisplay } from '../src/sources/us/money.ts';

const STORE_NAME = 'Test Store';
const ROUTE_URL = 'https://www.test-store.example/products/msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus';
const TITLE = 'MSI GeForce RTX 5060 Ti 16GB Ventus 2X OC Black Plus';
const MPN = 'TEST-MPN-16G';
const CAPTURE_TIME = '2026-12-20T18:00:00.000Z';

const route: DailyRequiredRequest = {
  key: 'product:9001',
  url: ROUTE_URL,
  origin: 'https://www.test-store.example',
  productId: '9001',
  mpn: MPN,
  boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
  configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  sellerKey: 'test-store',
  requestContextId: 'test-store-us-online-v1',
  purpose: 'product',
};

const scope: SourceScope = {
  sourceKey: 'test-store',
  country: 'US',
  region: null,
  locale: 'en-US',
  channel: 'web',
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  boundaryVersion: 1,
  timezone: 'America/New_York',
};

const capture = (html: string): Capture => ({
  requestKey: route.key,
  url: route.url,
  finalUrl: route.url,
  status: 200,
  bytes: new TextEncoder().encode(html),
  fetchedAt: CAPTURE_TIME,
  verifiedAt: CAPTURE_TIME,
});

const BASE_OFFER = {
  '@type': 'Offer',
  priceCurrency: 'USD',
  price: '599.99',
  itemCondition: 'https://schema.org/NewCondition',
  availability: 'https://schema.org/InStock',
  url: ROUTE_URL,
  seller: { '@type': 'Organization', name: STORE_NAME },
  priceValidUntil: '2027-12-20',
};

const BASE_LD = {
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: TITLE,
  sku: route.productId,
  mpn: MPN,
  brand: { '@type': 'Brand', name: 'MSI' },
  offers: BASE_OFFER,
};

function htmlWith(options: {
  ld?: unknown;
  rawLd?: string;
  h1?: string | null;
  priceText?: string;
  stockText?: string;
  shipNote?: string;
} = {}): string {
  const {
    ld = BASE_LD,
    rawLd,
    h1 = TITLE,
    priceText = '$599.99',
    stockText = 'In stock',
    shipNote = 'Ships from our warehouse in the US states.',
  } = options;
  const ldBody = rawLd ?? JSON.stringify(ld);
  return `<!doctype html>
<html lang="en">
<head>
<title>${TITLE} | ${STORE_NAME}</title>
<link rel="canonical" href="${ROUTE_URL}" />
<script type="application/ld+json">${ldBody}</script>
</head>
<body>
<main>
${h1 === null ? '' : `<h1>${h1}</h1>`}
<p>MPN: <span class="product-mpn">${MPN}</span></p>
<p class="product-price">${priceText}</p>
<p class="product-stock">${stockText}</p>
<p class="ship-note">${shipNote}</p>
</main>
</body>
</html>`;
}

const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const shown = (name: string) => shownText(page, (el) => hasClass(el, name));
  const stock = shown('product-stock');
  const ships = shown('ship-note');
  return {
    title: shownText(page, (el) => tagName(el) === 'h1'),
    brand: ld.brand,
    productId: [ld.sku],
    mpn: [ld.mpn, shown('product-mpn')],
    price: [ld.price, parseUsdDisplay(shown('product-price') ?? '')],
    currency: [ld.currency],
    condition: [ld.condition],
    stock: [ld.stock, stock === 'In stock' ? 'in_stock' : stock === 'Out of stock' ? 'out' : null],
    terms: findAll(page.document, (el) => hasClass(el, 'coupon-price')).length === 0 ? 'regular' : 'coupon',
    tax: 'unknown',
    usEvidence: ships !== null && /\bUS states\b/.test(ships) ? ships : null,
  };
};

const adapterFor = (readProduct: ReadProduct) =>
  productPage({ request: route, storeName: STORE_NAME, read: readProduct })('1.0.0');

const decode = (readProduct: ReadProduct, html = htmlWith()) =>
  adapterFor(readProduct).decodeRequired!(scope, capture(html), route);

function makePage(html: string): UsPage {
  const cap = capture(html);
  const loaded = loadUsDom(cap.bytes);
  if (!loaded.ok) throw new Error(`inline page did not load: ${loaded.code}`);
  return {
    route,
    scope,
    capture: cap,
    inert: loaded.value.inert,
    document: loaded.value.document,
    required: route,
    storeName: STORE_NAME,
    issues: [],
  };
}

test('an agreed reading builds one product-page row through decode and decodeRequired', () => {
  const adapter = productPage({ request: route, storeName: STORE_NAME, read })('1.0.0');
  assert.equal(adapter.key, 'test-store');
  assert.equal(adapter.version, '1.0.0');
  assert.equal(typeof adapter.decodeRequired, 'function');
  const page = adapter.decode(scope, capture(htmlWith()));
  assert.deepEqual(page, adapter.decodeRequired!(scope, capture(htmlWith()), route));
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  assert.equal(page.next.length, 0);
  assert.equal(page.terminal, true);
  assert.deepEqual(page.rows[0], {
    itemKey: '9001',
    listingKey: 'product:9001',
    sellerKey: 'test-store',
    sellerName: 'Test Store',
    url: ROUTE_URL,
    title: TITLE,
    brand: 'MSI',
    mpn: MPN,
    attrs: {
      productId: '9001',
      printedMpn: MPN,
      regionStatus: 'verified',
      regionBasis: 'Ships from our warehouse in the US states.',
    },
    condition: 'new',
    terms: 'regular',
    tax: 'unknown',
    stock: 'in_stock',
    price: '599.99',
    currency: 'USD',
    shipping: null,
    regionEvidence: 'US-online',
    locator: 'product-page',
  });
});

type ReadPatch = (reading: ProductReading) => ProductReading;
const patched = (patch: ReadPatch): ReadProduct => (page) => patch(read(page));
const withOffer = (offer: Record<string, unknown>, product: Record<string, unknown> = {}) => ({
  ...BASE_LD,
  ...product,
  offers: { ...BASE_OFFER, ...offer },
});

test('one-field faults yield their issue code and no row', () => {
  const price = { minor: '60000', decimal: '600.00' };
  const cases: Array<{ name: string; code: string; read?: ReadProduct; html?: string }> = [
    { name: 'missing productId', code: 'PRODUCT_MISMATCH', read: patched((r) => ({ ...r, productId: [null] })) },
    { name: 'conflicting productId', code: 'IDENTITY_EVIDENCE_CONFLICT', read: patched((r) => ({ ...r, productId: ['9001', '9002'] })) },
    { name: 'unreviewed productId', code: 'PRODUCT_MISMATCH', read: patched((r) => ({ ...r, productId: ['9002'] })) },
    { name: 'missing mpn', code: 'PRODUCT_MISMATCH', read: patched((r) => ({ ...r, mpn: [null] })) },
    { name: 'conflicting mpn', code: 'IDENTITY_EVIDENCE_CONFLICT', read: patched((r) => ({ ...r, mpn: [MPN, 'OTHER-MPN'] })) },
    { name: 'unreviewed mpn', code: 'PRODUCT_MISMATCH', read: patched((r) => ({ ...r, mpn: ['OTHER-MPN'] })) },
    { name: 'price missing/unreadable', code: 'PRICE_INVALID', read: patched((r) => ({ ...r, price: [null, null] })) },
    { name: 'price differs between places', code: 'PRICE_CONFLICT', read: patched((r) => ({ ...r, price: [r.price[0], price] })) },
    { name: 'missing currency', code: 'PRICE_SEMANTICS_CHANGED', read: patched((r) => ({ ...r, currency: [null] })) },
    { name: 'non-USD currency', code: 'PRICE_SEMANTICS_CHANGED', read: patched((r) => ({ ...r, currency: ['EUR'] })) },
    { name: 'conflicting currency', code: 'PRICE_SEMANTICS_CHANGED', read: patched((r) => ({ ...r, currency: ['USD', 'EUR'] })) },
    { name: 'missing stock', code: 'AVAILABILITY_UNKNOWN', read: patched((r) => ({ ...r, stock: [null] })) },
    { name: 'conflicting stock', code: 'AVAILABILITY_UNKNOWN', read: patched((r) => ({ ...r, stock: ['in_stock', 'out'] })) },
    { name: 'unknown stock', code: 'AVAILABILITY_UNKNOWN', read: patched((r) => ({ ...r, stock: ['unknown'] })) },
    { name: 'missing condition', code: 'CONDITION_UNKNOWN', read: patched((r) => ({ ...r, condition: [null] })) },
    { name: 'conflicting condition', code: 'CONDITION_UNKNOWN', read: patched((r) => ({ ...r, condition: ['new', 'used'] })) },
    { name: 'used condition', code: 'CONDITION_UNKNOWN', read: patched((r) => ({ ...r, condition: ['used'] })) },
    { name: 'refurbished title', code: 'CONDITION_UNKNOWN', read: patched((r) => ({ ...r, title: `Refurbished ${TITLE}` })) },
    { name: 'non-regular terms', code: 'PRICE_SEMANTICS_CHANGED', read: patched((r) => ({ ...r, terms: 'coupon' })) },
    { name: 'missing title', code: 'STRUCTURE_UNRECOGNIZED', html: htmlWith({ h1: null }) },
    { name: 'missing US evidence', code: 'REGION_EVIDENCE_UNVERIFIED', html: htmlWith({ shipNote: 'Ships from our warehouse.' }) },
    { name: 'no Product JSON-LD', code: 'STRUCTURE_UNRECOGNIZED', html: htmlWith({ ld: { '@context': 'https://schema.org' } }) },
    { name: 'two Product JSON-LD', code: 'STRUCTURE_UNRECOGNIZED', html: htmlWith({ ld: [BASE_LD, { ...BASE_LD, sku: '9002' }] }) },
    { name: 'AggregateOffer', code: 'NO_OFFER_JSONLD', html: htmlWith({ ld: withOffer({ '@type': 'AggregateOffer', lowPrice: '599.99' }) }) },
    { name: 'two Offers', code: 'NO_OFFER_JSONLD', html: htmlWith({ ld: { ...BASE_LD, offers: [BASE_OFFER, BASE_OFFER] } }) },
    { name: 'foreign seller', code: 'SELLER_SEMANTICS_CHANGED', html: htmlWith({ ld: withOffer({ seller: { '@type': 'Organization', name: 'Foreign Store' } }) }) },
    { name: 'foreign Offer URL', code: 'PRODUCT_URL_MISMATCH', html: htmlWith({ ld: withOffer({ url: 'https://www.test-store.example/products/other' }) }) },
    { name: 'expired validity', code: 'PRICE_EXPIRED', html: htmlWith({ ld: withOffer({ priceValidUntil: '2026-12-19' }) }) },
    { name: 'invalid validity', code: 'PRICE_SEMANTICS_CHANGED', html: htmlWith({ ld: withOffer({ priceValidUntil: 'not-a-date' }) }) },
    { name: 'malformed JSON-LD', code: 'JSONLD_PARSE_ERROR', html: htmlWith({ rawLd: '{"@type":"Product"' }) },
  ];
  for (const entry of cases) {
    const page = decode(entry.read ?? read, entry.html ?? htmlWith());
    assert.equal(page.rows.length, 0, `${entry.name}: expected no row`);
    assert.ok(
      page.issues.some((issue) => issue.code === entry.code),
      `${entry.name}: expected ${entry.code}, got ${page.issues.map((issue) => issue.code).join(',')}`,
    );
  }
});

test('jsonLdProduct refuses two Products, an AggregateOffer, a foreign seller or URL, and an expired price', () => {
  const cases: Array<{ name: string; ld: unknown; codes: string[] }> = [
    { name: 'two Products', ld: [BASE_LD, { ...BASE_LD, sku: '9002' }], codes: ['STRUCTURE_UNRECOGNIZED'] },
    { name: 'AggregateOffer', ld: withOffer({ '@type': 'AggregateOffer', lowPrice: '599.99' }), codes: ['NO_OFFER_JSONLD'] },
    {
      name: 'foreign seller',
      ld: withOffer({ seller: { '@type': 'Organization', name: 'Foreign Store' } }),
      codes: ['SELLER_SEMANTICS_CHANGED'],
    },
    {
      name: 'foreign URL',
      ld: withOffer({ url: 'https://www.test-store.example/products/other' }),
      codes: ['PRODUCT_URL_MISMATCH'],
    },
    { name: 'expired price', ld: withOffer({ priceValidUntil: '2026-12-19' }), codes: ['PRICE_EXPIRED'] },
  ];
  for (const entry of cases) {
    const page = makePage(htmlWith({ ld: entry.ld }));
    jsonLdProduct(page);
    assert.deepEqual(page.issues.map((issue) => issue.code), entry.codes, entry.name);
    for (const issue of page.issues) {
      assert.equal(issue.severity, 'row', entry.name);
      assert.ok(issue.locator?.startsWith('jsonld:'), entry.name);
    }
  }
});

test('jsonLdProduct resolves an @id seller reference and refuses a foreign organization', () => {
  const graphFor = (name: string) => ({
    '@context': 'https://schema.org',
    '@graph': [
      {
        ...BASE_LD,
        offers: { ...BASE_OFFER, seller: { '@id': 'https://www.test-store.example/#organization' } },
      },
      {
        '@type': ['Organization', 'OnlineStore'],
        '@id': 'https://www.test-store.example/#organization',
        name,
        url: 'https://www.test-store.example/',
      },
    ],
  });
  const ok = decode(read, htmlWith({ ld: graphFor(STORE_NAME) }));
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.rows.length, 1);
  const foreign = decode(read, htmlWith({ ld: graphFor('Foreign Store') }));
  assert.equal(foreign.rows.length, 0);
  assert.ok(foreign.issues.some((issue) => issue.code === 'SELLER_SEMANTICS_CHANGED'));
});
