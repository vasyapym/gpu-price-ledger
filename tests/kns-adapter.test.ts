import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { StrictKnsDailyAdapter } from '../src/sources/kns/daily-adapter.ts';
import { REVIEWED_REQUEST, REVIEWED_SCOPE } from '../src/sources/kns/request.ts';
import type { Capture, DailyRequiredRequest, Page, SourceScope } from '../src/domain/adapter.ts';

const adapter = new StrictKnsDailyAdapter('1.0.0');

async function fixtureText(): Promise<string> {
  return readFile(
    path.resolve('fixtures/sources/kns/pages/2026-12-21/product-758716.html'),
    'utf8',
  );
}

function captureFor(bytes: Buffer, overrides: Partial<Capture> = {}): Capture {
  return {
    requestKey: REVIEWED_REQUEST.key,
    url: REVIEWED_REQUEST.url,
    finalUrl: REVIEWED_REQUEST.url,
    status: 200,
    bytes,
    fetchedAt: '2026-12-21T09:02:13.000Z',
    verifiedAt: '2026-12-21T09:02:13.000Z',
    ...overrides,
  };
}

function decodeHtml(html: string, overrides: Partial<Capture> = {}): Page {
  return adapter.decodeRequired(REVIEWED_SCOPE, captureFor(Buffer.from(html, 'utf8'), overrides), REVIEWED_REQUEST);
}

function once(html: string, from: string, to: string): string {
  const index = html.indexOf(from);
  assert.notEqual(index, -1, `fixture text not found: ${from.slice(0, 80)}`);
  assert.equal(html.indexOf(from, index + from.length), -1, `fixture text is not unique: ${from.slice(0, 80)}`);
  return html.slice(0, index) + to + html.slice(index + from.length);
}

function expectFailure(page: Page, code?: string): void {
  assert.equal(page.rows.length, 0);
  assert.equal(page.terminal, true);
  assert.ok(page.issues.length > 0);
  if (code) assert.ok(page.issues.some((issue) => issue.code === code), JSON.stringify(page.issues));
}

const PRICE_BLOCK =
  '<div class="goods-price-block">\n' +
  '            <div class="price-title">Цена:</div>\n' +
  '            <span class="price-val">122 699</span><span class="price-valute">руб.</span>\n' +
  '            <span class="price-org">Включая НДС 22%</span>\n' +
  '            <span class="price-old" data-text="136 196">136 196 руб.</span>\n' +
  '            <span class="goods-sale-persent">9,91%</span>\n' +
  '            <a class="legal-offer-action" href="/legal/offer">Создать оферту ЕАИСТ</a>\n' +
  '            <a class="price-club-block" href="/ncd-1-1-1227/news.html"><span class="price-club">122 085</span></a>\n' +
  '          </div>';

const BASKET =
  '<button\n' +
  '            class="btn basket-add"\n' +
  '            type="submit"\n' +
  '            data-ga-event="add_to_cart"\n' +
  '            data-ga-id="758716"\n' +
  '            data-ga-list-id="goods_card"\n' +
  '            data-ga-value="122698.6500"\n' +
  '            onclick="RemoveCookie(\'setPaymentID\'); return basket_addFunc(17077, 758716);">В корзину</button>';

function withoutSaleFields(html: string): string {
  let out = once(html, PRICE_BLOCK, '');
  out = once(out, BASKET, '');
  out = once(out, '          <meta itemprop="price" content="122699">\n', '');
  out = once(out, '          <meta itemprop="priceCurrency" content="RUB">\n', '');
  return out;
}


function newLayoutHtml(base: string): string {
  let out = base
    .replace('<header class="site-header">', '<div class="menu-info desktop-only">')
    .replace('</header>', '</div>')
    .replace('<h1 itemprop="name">', '<h1>')
    .replace(
      '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/NewCondition">',
      '<div class="w-100"><meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/NewCondition"></div>',
    )
    .replace('          <meta itemprop="priceValidUntil" content="2029-12-31">\n', '')
    .replace('Тип памяти', 'Тип видеопамяти')
    .replace('Интерфейс', 'Версия PCI Express')
    .replace('Разрядность шины', 'Разрядность шины видеопамяти');
  out = out.replace(
    /<div class="field-ex-row">\s*<div class="field-ex-name">([^<]+)<\/div>\s*<div class="field-ex-value">([^<]+)<\/div>\s*<\/div>/g,
    (_, label, value) =>
      `<div class="row gx-0 my-2 align-items-end">` +
      `<div class="col-6 col-md-7 field-ex-name">${label}</div>` +
      `<div class="col-6 col-md-5" data-id="1">` +
      `<div class="d-inline-block position-relative" data-popover="">` +
      `<span class="text-nounderline f-link-block text-primary cursor-pointer word-break-all">${value}</span>` +
      `<div class="popover fade bs-popover-bottom bg-gray-200 p-2" role="tooltip">` +
      `<div class="font-08rem"><b>${value}</b><br><span class="nw">смотреть в других:</span></div>` +
      `<div class="p"><a href="/catalog/x">моделях Asus</a></div>` +
      `</div></div></div></div>`,
  );
  return out;
}

test('KNS restructured 2027 layout parses with nested condition metadata, link-tooltip specs and menu contacts', async () => {
  const html = newLayoutHtml(await fixtureText());
  const page = decodeHtml(html);
  assert.deepEqual(page.issues, []);
  assert.equal(page.rows.length, 1);
  const row = page.rows[0]!;
  assert.equal(row.stock, 'in_stock');
  assert.equal(row.price, '122699');
  assert.equal(row.tax, 'included');
  assert.equal(row.regionEvidence, 'Москва');
  assert.equal(row.attrs.regionStatus, undefined);
});

test('KNS positive witness returns exact semantic candidate and terminal one-row scope', async () => {
  const base = await fixtureText();
  const page = decodeHtml(base);
  assert.deepEqual(page, {
    rows: [
      {
        itemKey: '758716',
        listingKey: '758716',
        sellerKey: 'kns',
        sellerName: 'KNS',
        url: REVIEWED_REQUEST.url,
        title: 'Видеокарта ASUS nVidia GeForce RTX 5060 Ti 16Gb DUAL-RTX5060TI-O16G',
        brand: 'ASUS',
        mpn: 'DUAL-RTX5060TI-O16G',
        attrs: { manufacturerPn: '90YV0MH0-M0NA00' },
        condition: 'new',
        terms: 'regular',
        tax: 'included',
        stock: 'in_stock',
        price: '122699',
        currency: 'RUB',
        shipping: null,
        regionEvidence: 'Москва',
        locator: 'product:758716',
      },
    ],
    next: [],
    declaredTotal: 1,
    terminal: true,
    issues: [],
  });

  // Positive mutation: remove old/discount/club/analytics, change visible and structured price
  // together and change relative delivery wording.
  let mutated = once(base, '<span class="price-old" data-text="136 196">136 196 руб.</span>\n            ', '');
  mutated = once(mutated, '<span class="goods-sale-persent">9,91%</span>\n            ', '');
  mutated = once(
    mutated,
    '<a class="price-club-block" href="/ncd-1-1-1227/news.html"><span class="price-club">122 085</span></a>',
    '',
  );
  mutated = once(mutated, ' data-ga-value="122698.6500"', '');
  mutated = once(mutated, '<span class="price-val">122 699</span>', '<span class="price-val">130 500</span>');
  mutated = once(mutated, '<meta itemprop="price" content="122699">', '<meta itemprop="price" content="130500">');
  mutated = once(mutated, 'послезавтра, бесплатно', 'через три дня, бесплатно');
  mutated = once(mutated, 'послезавтра, от 450р.', 'через три дня, от 500р.');
  const second = decodeHtml(mutated);
  assert.deepEqual(second.issues, []);
  assert.equal(second.rows.length, 1);
  assert.equal(second.rows[0]?.price, '130500');
  assert.equal(second.rows[0]?.tax, 'included');
  assert.equal(second.rows[0]?.shipping, null);
});

test('KNS strict scope, required request, capture identity and status authority', async () => {
  const base = await fixtureText();
  const bytes = Buffer.from(base, 'utf8');
  const requiredFields: Array<keyof DailyRequiredRequest> = [
    'key',
    'url',
    'origin',
    'productId',
    'mpn',
    'boardSlug',
    'configSlug',
    'sellerKey',
    'requestContextId',
    'purpose',
  ];
  for (const field of requiredFields) {
    const required = { ...REVIEWED_REQUEST, [field]: `${REVIEWED_REQUEST[field]}-changed` } as DailyRequiredRequest;
    expectFailure(
      adapter.decodeRequired(REVIEWED_SCOPE, captureFor(bytes), required),
      'BOUNDARY_MISMATCH',
    );
  }
  const scopeFields: Array<keyof SourceScope> = [
    'sourceKey',
    'country',
    'region',
    'locale',
    'channel',
    'assortment',
    'boundaryVersion',
    'timezone',
  ];
  for (const field of scopeFields) {
    const scope = {
      ...REVIEWED_SCOPE,
      [field]: field === 'boundaryVersion' ? REVIEWED_SCOPE.boundaryVersion + 1 : `${String(REVIEWED_SCOPE[field])}-changed`,
    } as SourceScope;
    expectFailure(
      adapter.decodeRequired(scope, captureFor(bytes), REVIEWED_REQUEST),
      'BOUNDARY_MISMATCH',
    );
    expectFailure(adapter.decode(scope, captureFor(bytes)), 'BOUNDARY_MISMATCH');
  }
  expectFailure(decodeHtml(base, { requestKey: 'product:000000' }), 'PRODUCT_MISMATCH');
  expectFailure(decodeHtml(base, { url: `${REVIEWED_REQUEST.url}?x=1` }), 'PRODUCT_MISMATCH');
  expectFailure(decodeHtml(base, { finalUrl: 'https://www.kns.ru/' }), 'PRODUCT_MISMATCH');
  expectFailure(decodeHtml(base, { status: 404 }), 'HTTP_STATUS');
  expectFailure(decodeHtml(base, { bytes: new Uint8Array([0xff, 0xfe]) }), 'UNSUPPORTED_CHARSET');
  const plainDecode = adapter.decode(REVIEWED_SCOPE, captureFor(bytes));
  assert.deepEqual(plainDecode.issues, []);
  assert.equal(plainDecode.rows.length, 1);
});

test('KNS product identity, structure and cross-product contamination fail hard', async () => {
  const base = await fixtureText();
  const cases: Array<[string, string]> = [
    [
      'wrong canonical',
      once(
        base,
        '<link rel="canonical" href="https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/">',
        '<link rel="canonical" href="https://www.kns.ru/product/other/">',
      ),
    ],
    [
      'conflicting canonical',
      once(
        base,
        '<link rel="canonical" href="https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/">',
        '<link rel="canonical" href="https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/"><link rel="canonical" href="https://www.kns.ru/other/">',
      ),
    ],
    [
      'wrong sku',
      once(base, '<span class="product-sku" itemprop="sku">758716</span>', '<span class="product-sku" itemprop="sku">758717</span>'),
    ],
    [
      'wrong PN',
      once(
        base,
        '<div class="field-ex-name">PN</div>\n            <div class="field-ex-value">90YV0MH0-M0NA00</div>',
        '<div class="field-ex-name">PN</div>\n            <div class="field-ex-value">90YV0MH6-M0NA00</div>',
      ),
    ],
    [
      'WHITE suffix',
      once(
        base,
        'DUAL-RTX5060TI-O16G</h1>',
        'DUAL-RTX5060TI-O16G-WHITE</h1>',
      ),
    ],
    [
      '8 GB memory',
      once(base, '16 Гб (16384 Мб)', '8 Гб (8192 Мб)'),
    ],
    [
      'PRIME model',
      once(base, 'GeForce RTX 5060 Ti Dual OC', 'GeForce RTX 5060 Ti PRIME OC'),
    ],
    [
      'incompatible revision',
      once(
        base,
        '</section>\n      </div>\n    </div>',
        '<div class="field-ex-row"><div class="field-ex-name">Ревизия</div><div class="field-ex-value">2.0</div></div>\n        </section>\n      </div>\n    </div>',
      ),
    ],
    [
      'competing primary offer',
      once(
        base,
        '<section class="product-specs">',
        '<div class="goods-column-price" itemprop="offers" itemscope itemtype="http://schema.org/Offer"></div>\n        <section class="product-specs">',
      ),
    ],
    [
      'different brand',
      once(base, '<meta itemprop="name" content="Asus">', '<meta itemprop="name" content="MSI">'),
    ],
    [
      'PRIME GPU spec',
      once(base, 'NVIDIA GeForce RTX 5060 Ti</div>', 'NVIDIA GeForce RTX 5070 Ti</div>'),
    ],
  ];
  for (const [label, html] of cases) {
    assert.notEqual(html, base, label);
    expectFailure(decodeHtml(html));
  }

  // A cheaper recommendation never substitutes for the primary offer.
  const expensive = once(base, '<span class="price-val">122 699</span>', '<span class="price-val">130 000</span>');
  const adjusted = once(
    once(expensive, '<meta itemprop="price" content="122699">', '<meta itemprop="price" content="130000">'),
    ' data-ga-value="122698.6500"',
    '',
  );
  const page = decodeHtml(adjusted);
  assert.equal(page.rows[0]?.price, '130000');
  assert.equal(page.rows[0]?.tax, 'included');

  // Moving the only condition assertion into a recommendation fails the primary positive.
  const conditionMeta =
    '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/NewCondition">\n          ';
  const moved = once(
    once(base, conditionMeta, ''),
    '<section class="recommendations">',
    `<section class="recommendations">${conditionMeta}`,
  );
  expectFailure(decodeHtml(moved), 'CONDITION_MISSING');

  // Non-product and structurally incomplete responses fail hard rather than becoming negatives.
  expectFailure(decodeHtml('<!doctype html><html><body><h1>Каталог</h1></body></html>'));
  expectFailure(decodeHtml(once(base, '<h1 itemprop="name">Видеокарта ASUS nVidia GeForce RTX 5060 Ti 16Gb DUAL-RTX5060TI-O16G</h1>', '')));
  expectFailure(
    decodeHtml(
      once(
        base,
        '<div class="goods-column-price" itemprop="offers" itemscope itemtype="http://schema.org/Offer">',
        '<div class="other-column" itemprop="offers" itemscope itemtype="http://schema.org/Offer">',
      ),
    ),
  );
});

test('KNS condition evidence distinguishes positive, nonnew ineligible, missing and conflict', async () => {
  const base = await fixtureText();
  const conditionMeta =
    '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/NewCondition">';
  const used = decodeHtml(once(base, conditionMeta, '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/UsedCondition">'));
  assert.deepEqual(used.issues, []);
  assert.equal(used.rows[0]?.condition, 'used');
  assert.equal(used.rows[0]?.terms, 'regular');

  const refurbished = decodeHtml(
    once(
      base,
      conditionMeta,
      '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/RefurbishedCondition">',
    ),
  );
  assert.deepEqual(refurbished.issues, []);
  assert.equal(refurbished.rows[0]?.condition, 'refurbished');

  expectFailure(decodeHtml(once(base, conditionMeta, '')), 'CONDITION_MISSING');
  expectFailure(
    decodeHtml(
      once(
        base,
        conditionMeta,
        '<meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/InStoreOnly">',
      ),
    ),
    'CONDITION_MISSING',
  );
  const notice = once(
    base,
    '        <section class="product-specs">',
    '        <p class="condition-notice">Витринный образец. Внешний вид: легкое Б/У</p>\n        <section class="product-specs">',
  );
  expectFailure(decodeHtml(notice), 'CONDITION_CONFLICT');
});

test('KNS ordinary basket control and handler are strict and restricted sales stay ineligible rows', async () => {
  const base = await fixtureText();
  expectFailure(decodeHtml(once(base, 'return basket_addFunc(17077, 758716);', 'return basket_addFunc(17077, 758717);')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, 'return basket_addFunc(17077, 758716);', 'return basket_addFunc(17078, 758716);')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, 'data-ga-event="add_to_cart"', 'data-ga-event="remove_from_cart"')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, 'data-ga-id="758716"', 'data-ga-id="758717"')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, 'data-ga-list-id="goods_card"', 'data-ga-list-id="other_list"')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, '<button\n            class="btn basket-add"', '<button\n            disabled\n            class="btn basket-add"')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, 'RemoveCookie(\'setPaymentID\'); return basket_addFunc(17077, 758716);', 'setPaymentID(\'x\'); return basket_addFunc(17077, 758716);')), 'BASKET_MISSING');
  expectFailure(decodeHtml(once(base, BASKET, '')), 'BASKET_MISSING');

  const clubOnly = decodeHtml(
    once(
      base,
      '<section class="product-specs">',
      '<p class="sale-restriction">Только для участников клуба</p>\n        <section class="product-specs">',
    ),
  );
  assert.deepEqual(clubOnly.issues, []);
  assert.equal(clubOnly.rows.length, 1);
  assert.equal(clubOnly.rows[0]?.terms, 'member');
  assert.equal(clubOnly.rows[0]?.price, null);
  assert.equal(clubOnly.rows[0]?.stock, 'in_stock');

  const minimumTwo = decodeHtml(
    once(
      base,
      '<section class="product-specs">',
      '<p class="sale-restriction">Минимальный заказ: 2 шт.</p>\n        <section class="product-specs">',
    ),
  );
  assert.deepEqual(minimumTwo.issues, []);
  assert.equal(minimumTwo.rows[0]?.terms, 'unknown');
  assert.equal(minimumTwo.rows[0]?.attrs.termsReason, 'minimum_quantity');
  assert.equal(minimumTwo.rows[0]?.price, null);

  const quoteOnly = decodeHtml(
    once(
      base,
      '<section class="product-specs">',
      '<p class="sale-restriction">Только по запросу</p>\n        <section class="product-specs">',
    ),
  );
  assert.equal(quoteOnly.rows[0]?.terms, 'unknown');
  assert.equal(quoteOnly.rows[0]?.attrs.termsReason, 'quote_only');
});

test('KNS recognized stock loss, preorder and backorder are complete ineligible rows; contradictions fail', async () => {
  const base = await fixtureText();
  const stockLoss = withoutSaleFields(base);
  const out = decodeHtml(
    once(
      once(
        stockLoss,
        'content="http://schema.org/InStock"',
        'content="http://schema.org/OutOfStock"',
      ),
      '<span class="goods-status status-30">В наличии на складе</span>',
      '<span class="goods-status status-30">Нет в наличии</span>',
    ),
  );
  assert.deepEqual(out.issues, []);
  assert.equal(out.rows.length, 1);
  assert.equal(out.declaredTotal, 1);
  assert.equal(out.rows[0]?.stock, 'out');
  assert.equal(out.rows[0]?.price, null);
  assert.equal(out.rows[0]?.currency, null);
  assert.equal(out.rows[0]?.terms, 'unknown');
  assert.equal(out.rows[0]?.condition, 'new');
  assert.equal(out.rows[0]?.mpn, 'DUAL-RTX5060TI-O16G');

  const preorder = decodeHtml(
    once(
      once(stockLoss, 'content="http://schema.org/InStock"', 'content="http://schema.org/PreOrder"'),
      '<span class="goods-status status-30">В наличии на складе</span>',
      '<span class="goods-status">Предзаказ</span>',
    ),
  );
  assert.deepEqual(preorder.issues, []);
  assert.equal(preorder.rows[0]?.stock, 'preorder');
  assert.equal(preorder.rows[0]?.price, null);

  const backorder = decodeHtml(
    once(
      once(stockLoss, 'content="http://schema.org/InStock"', 'content="http://schema.org/BackOrder"'),
      '<span class="goods-status status-30">В наличии на складе</span>',
      '<span class="goods-status">Под заказ</span>',
    ),
  );
  assert.deepEqual(backorder.issues, []);
  assert.equal(backorder.rows[0]?.stock, 'out');
  assert.equal(backorder.rows[0]?.attrs.stockReason, 'backorder');

  // Explicit loss with retained ordinary price keeps both actual observations.
  const outWithPrice = decodeHtml(
    once(
      once(
        once(base, 'content="http://schema.org/InStock"', 'content="http://schema.org/OutOfStock"'),
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status status-30">Нет в наличии</span>',
      ),
      BASKET,
      '',
    ),
  );
  assert.equal(outWithPrice.rows[0]?.stock, 'out');
  assert.equal(outWithPrice.rows[0]?.price, '122699');
  assert.equal(outWithPrice.rows[0]?.currency, 'RUB');

  // Missing or unrecognized stock without explicit loss fails hard.
  expectFailure(
    decodeHtml(
      once(
        once(stockLoss, '<meta itemprop="availability" content="http://schema.org/InStock">\n          ', ''),
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status">Нет данных</span>',
      ),
    ),
  );
  expectFailure(
    decodeHtml(
      once(
        stockLoss,
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status">Нет данных</span>',
      ),
    ),
    'AVAILABILITY_CONFLICT',
  );
  // Contradictions between visible and structured stock, or stock loss with enabled basket.
  expectFailure(
    decodeHtml(
      once(
        base,
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status status-30">Нет в наличии</span>',
      ),
    ),
    'AVAILABILITY_CONFLICT',
  );
  expectFailure(
    decodeHtml(
      once(
        once(base, 'content="http://schema.org/InStock"', 'content="http://schema.org/OutOfStock"'),
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status status-30">Предзаказ</span>',
      ),
    ),
    'AVAILABILITY_CONFLICT',
  );
  expectFailure(
    decodeHtml(
      once(
        once(stockLoss, 'content="http://schema.org/InStock"', 'content="http://schema.org/OutOfStock"'),
        '<span class="goods-status status-30">В наличии на складе</span>',
        '<span class="goods-status status-30">Нет в наличии</span>',
      ).replace('</div>\n        </div>', `${BASKET}</div>\n        </div>`),
    ),
  );
});

test('KNS price lanes, exact arithmetic, analytics rounding, currency and tax rules', async () => {
  const base = await fixtureText();
  // Old and club amounts are lower/alternative but ordinary lane wins.
  const positive = decodeHtml(base);
  assert.equal(positive.rows[0]?.price, '122699');
  assert.equal(positive.rows[0]?.tax, 'included');
  assert.equal(positive.rows[0]?.shipping, null);

  expectFailure(
    decodeHtml(once(base, '<meta itemprop="price" content="122699">', '<meta itemprop="price" content="122698">')),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(once(base, '<span class="price-val">122 699</span>', '<span class="price-val">122 69</span>')),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(once(base, '<span class="price-val">122 699</span>', '<span class="price-val">122,699</span>')),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(once(base, '<meta itemprop="priceCurrency" content="RUB">', '<meta itemprop="priceCurrency" content="USD">')),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(
      once(
        base,
        '<span class="price-val">122 699</span><span class="price-valute">руб.</span>',
        '<span class="price-val">122 699</span><span class="price-valute">$</span>',
      ),
    ),
    'PRICE_INVALID',
  );
  expectFailure(decodeHtml(once(base, '<span class="price-val">122 699</span>', '<span class="price-val"></span>')), 'PRICE_INVALID');
  expectFailure(decodeHtml(once(base, 'data-ga-value="122698.6500"', 'data-ga-value="122698.4900"')), 'PRICE_INVALID');
  expectFailure(decodeHtml(once(base, 'data-ga-value="122698.6500"', 'data-ga-value=""')), 'PRICE_INVALID');
  expectFailure(decodeHtml(once(base, 'data-ga-value="122698.6500"', 'data-ga-value="abc"')), 'PRICE_INVALID');
  expectFailure(
    decodeHtml(once(base, 'content="2029-12-31"', 'content="2020-01-01"')),
    'PRICE_INVALID',
  );

  const noTax = decodeHtml(once(base, '<span class="price-org">Включая НДС 22%</span>', ''));
  assert.deepEqual(noTax.issues, []);
  assert.equal(noTax.rows[0]?.tax, 'unknown');
  assert.equal(noTax.rows[0]?.price, '122699');

  const excludedTax = decodeHtml(
    once(
      base,
      '<span class="price-org">Включая НДС 22%</span>',
      '<span class="price-org">Цена без НДС, НДС оплачивается дополнительно</span>',
    ),
  );
  assert.equal(excludedTax.rows[0]?.tax, 'excluded');

  expectFailure(
    decodeHtml(
      once(
        base,
        '<span class="price-org">Включая НДС 22%</span>',
        '<span class="price-org">Включая НДС 22%</span><span class="price-org">Цена без НДС, НДС оплачивается дополнительно</span>',
      ),
    ),
    'PRICE_INVALID',
  );
});

test('KNS Moscow witness requires the four-part chain and quarantines missing or contrary evidence', async () => {
  const base = await fixtureText();
  const noContact = decodeHtml(
    once(
      base,
      '      Москва, ул. Шарикоподшипниковская, 38, стр. 1\n      <span class="header-phone">+7 (495) 626-2020</span>',
      '',
    ),
  );
  assert.deepEqual(noContact.issues, []);
  assert.equal(noContact.rows[0]?.regionEvidence, '');
  assert.equal(noContact.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');

  const addressOnly = decodeHtml(
    once(
      base,
      '      Москва, ул. Шарикоподшипниковская, 38, стр. 1\n      <span class="header-phone">+7 (495) 626-2020</span>',
      '      Москва',
    ),
  );
  assert.equal(addressOnly.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');

  const noShippingCountry = decodeHtml(
    once(
      base,
      '            <div itemprop="shippingDestination" itemscope itemtype="http://schema.org/DefinedRegion">\n              <meta itemprop="addressCountry" content="RU">\n            </div>\n',
      '',
    ),
  );
  assert.equal(noShippingCountry.rows[0]?.regionEvidence, '');
  assert.equal(noShippingCountry.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');

  const noReturnCountry = decodeHtml(
    once(base, '<meta itemprop="applicableCountry" content="RU">\n            ', ''),
  );
  assert.equal(noReturnCountry.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');

  const contraryDestination = decodeHtml(
    once(base, '<meta itemprop="addressCountry" content="RU">', '<meta itemprop="addressCountry" content="KZ">'),
  );
  assert.equal(contraryDestination.rows[0]?.regionEvidence, '');
  assert.equal(contraryDestination.rows[0]?.attrs.regionStatus, 'REGION_MISMATCH');

  const contrarySelectedCity = decodeHtml(
    once(
      base,
      '<section class="recommendations">',
      '<div class="selected-city">Санкт-Петербург</div>\n    <section class="recommendations">',
    ),
  );
  assert.equal(contrarySelectedCity.rows[0]?.regionEvidence, '');
  assert.equal(contrarySelectedCity.rows[0]?.attrs.regionStatus, 'REGION_MISMATCH');

  const noFulfillment = decodeHtml(
    once(
      base,
      '          <div class="row fulfillment-row">\n            <div class="col-4">Самовывоз:</div>\n            <div class="col-8">послезавтра, бесплатно</div>\n          </div>\n',
      '',
    ),
  );
  assert.equal(noFulfillment.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');

  const nationalMarkers = decodeHtml(
    once(
      once(base, '  <footer class="site-footer">', '    <div data-region="RU"></div>\n    <div class="selected-region">Россия</div>\n  <footer class="site-footer">'),
      '  <footer class="site-footer">',
      '  <footer class="site-footer">',
    ),
  );
  assert.deepEqual(nationalMarkers.issues, []);
  assert.equal(nationalMarkers.rows[0]?.regionEvidence, 'Москва');

  const contraryDelivery = decodeHtml(
    once(
      base,
      '  <footer class="site-footer">',
      '    <p class="delivery-note">Доставка только по Санкт-Петербургу</p>\n  <footer class="site-footer">',
    ),
  );
  assert.equal(contraryDelivery.rows[0]?.regionEvidence, '');
  assert.equal(contraryDelivery.rows[0]?.attrs.regionStatus, 'REGION_MISMATCH');

  const footerContactOnly = decodeHtml(
    once(
      once(
        base,
        '      Москва, ул. Шарикоподшипниковская, 38, стр. 1\n      <span class="header-phone">+7 (495) 626-2020</span>',
        '',
      ),
      '  <footer class="site-footer">',
      '  <footer class="site-footer">\n    <div class="header-contact">Москва, ул. Шарикоподшипниковская, 38, стр. 1 <span>+7 (495) 626-2020</span></div>',
    ),
  );
  assert.equal(footerContactOnly.rows[0]?.regionEvidence, '');
  assert.equal(footerContactOnly.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');
});

test('KNS prose, markdown links, recommendations and unrelated units do not alter primary condition or terms', async () => {
  const base = await fixtureText();
  const description = once(
    base,
    '        <section class="product-specs">',
    '        <div class="product-description">Гарантия от дефектов, без повреждений. Только для юридических лиц. Только по запросу. Минимальный заказ: 2 шт. Только для участников клуба.</div>\n        <section class="product-specs">',
  );
  const positive = decodeHtml(description);
  assert.deepEqual(positive.issues, []);
  assert.equal(positive.rows[0]?.condition, 'new');
  assert.equal(positive.rows[0]?.terms, 'regular');
  assert.equal(positive.rows[0]?.price, '122699');

  const plainDescription = once(
    base,
    '        <section class="product-specs">',
    '        <p>Гарантия от дефектов, без повреждений.</p>\n        <section class="product-specs">',
  );
  const plainPositive = decodeHtml(plainDescription);
  assert.deepEqual(plainPositive.issues, []);
  assert.equal(plainPositive.rows[0]?.condition, 'new');

  const markdownSubtree = once(
    base,
    '        <section class="product-specs">',
    '        <div class="product-description"><a href="/catalog/utsenennye/"><span>Уцененные товары</span></a></div>\n        <section class="product-specs">',
  );
  const markdownPositive = decodeHtml(markdownSubtree);
  assert.deepEqual(markdownPositive.issues, []);
  assert.equal(markdownPositive.rows[0]?.condition, 'new');

  const recommendationOffer = once(
    base,
    '        <section class="product-specs">',
    '        <div class="recommendations">\n' +
      '          <div class="goods-column-price" itemprop="offers" itemscope itemtype="http://schema.org/Offer">\n' +
      '            <meta itemprop="itemCondition" itemtype="http://schema.org/OfferItemCondition" content="http://schema.org/UsedCondition">\n' +
      '            <meta itemprop="sku" content="999999">\n' +
      '            <span itemprop="brand">MSI</span>\n' +
      '            <meta itemprop="mpn" content="WRONG-MPN">\n' +
      '          </div>\n' +
      '          <p>Витринный образец. Внешний вид: Б/У. Гарантия от дефектов.</p>\n' +
      '        </div>\n' +
      '        <section class="product-specs">',
  );
  const recommendationPositive = decodeHtml(recommendationOffer);
  assert.deepEqual(recommendationPositive.issues, []);
  assert.equal(recommendationPositive.rows[0]?.brand, 'ASUS');
  assert.equal(recommendationPositive.rows[0]?.mpn, 'DUAL-RTX5060TI-O16G');
  assert.equal(recommendationPositive.rows[0]?.condition, 'new');

  const bandwidthRow = once(
    base,
    '          <div class="field-ex-row">\n            <div class="field-ex-name">Разрядность шины</div>\n            <div class="field-ex-value">128 бит</div>\n          </div>\n        </section>',
    '          <div class="field-ex-row">\n            <div class="field-ex-name">Разрядность шины</div>\n            <div class="field-ex-value">128 бит</div>\n          </div>\n          <div class="field-ex-row">\n            <div class="field-ex-name">Пропускная способность памяти</div>\n            <div class="field-ex-value">448 ГБ/с</div>\n          </div>\n        </section>',
  );
  const memoryPositive = decodeHtml(bandwidthRow);
  assert.deepEqual(memoryPositive.issues, []);
  assert.equal(memoryPositive.rows[0]?.price, '122699');

  expectFailure(
    decodeHtml(
      once(
        base,
        '<div class="field-ex-name">Тип памяти</div>\n            <div class="field-ex-value">GDDR7</div>',
        '<div class="field-ex-name">Тип памяти</div>\n            <div class="field-ex-value">GDDR6</div>',
      ),
    ),
    'PRODUCT_MISMATCH',
  );
});

test('KNS restricted and price-validity branches reject ambiguous, incomplete and contradictory price evidence', async () => {
  const base = await fixtureText();
  const restricted = once(
    base,
    '        <section class="product-specs">',
    '        <p class="sale-restriction">Только для участников клуба</p>\n        <section class="product-specs">',
  );
  const validRestricted = decodeHtml(restricted);
  assert.deepEqual(validRestricted.issues, []);
  assert.equal(validRestricted.rows[0]?.terms, 'member');
  assert.equal(validRestricted.rows[0]?.price, null);
  assert.equal(validRestricted.rows[0]?.currency, 'RUB');

  expectFailure(
    decodeHtml(once(restricted, '          <meta itemprop="price" content="122699">\n', '')),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(
      once(
        restricted,
        '            <div class="price-title">Цена:</div>',
        '            <div class="price-title">Цена:</div>\n            <div class="price-title">Цена:</div>',
      ),
    ),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(
      once(
        once(
          restricted,
          '<span class="price-val">122 699</span><span class="price-valute">руб.</span>\n            ',
          '',
        ),
        '<meta itemprop="price" content="122699">\n          ',
        '',
      ),
    ),
    'PRICE_INVALID',
  );
  expectFailure(
    decodeHtml(
      once(
        once(
          restricted,
          '<meta itemprop="priceCurrency" content="RUB">',
          '<meta itemprop="priceCurrency" content="USD">',
        ),
        '<span class="price-val">122 699</span><span class="price-valute">руб.</span>\n            ',
        '',
      ).replace('          <meta itemprop="price" content="122699">\n', ''),
    ),
    'PRICE_INVALID',
  );

  const duplicateValidity = once(
    base,
    '          <meta itemprop="priceValidUntil" content="2029-12-31">',
    '          <meta itemprop="priceValidUntil" content="2029-12-31">\n          <meta itemprop="priceValidUntil" content="2029-12-31">',
  );
  const duplicatePositive = decodeHtml(duplicateValidity);
  assert.deepEqual(duplicatePositive.issues, []);
  assert.equal(duplicatePositive.rows[0]?.price, '122699');
  expectFailure(
    decodeHtml(
      once(
        base,
        '          <meta itemprop="priceValidUntil" content="2029-12-31">',
        '          <meta itemprop="priceValidUntil" content="2029-12-31">\n          <meta itemprop="priceValidUntil" content="2030-01-01">',
      ),
    ),
    'PRICE_INVALID',
  );

  for (const unit of ['Руб.', 'РУБ.', 'руб.', '₽']) {
    const page = decodeHtml(
      once(
        base,
        '<span class="price-val">122 699</span><span class="price-valute">руб.</span>',
        `<span class="price-val">122 699</span><span class="price-valute">${unit}</span>`,
      ),
    );
    assert.deepEqual(page.issues, [], unit);
    assert.equal(page.rows[0]?.price, '122699');
  }
});
