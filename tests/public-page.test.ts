import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { safePublicHref } from '../src/domain/public-link.js';
import { stores } from '../src/public-page/catalog.js';
import { PublicSheetDeliveryError, renderCombinedSheet } from '../src/public-page/combined-sheet.js';
import { manualEdition } from '../src/public-page/edition.js';
import { productionPublicSheetMode } from '../src/public-page/production-sheet.js';
import { marketClock, sheetMoney } from '../src/public-page/sheet-format.js';
import { renderCombinedPriceSheet, renderManualPriceSheet } from '../src/public-page/two-market-sheet.js';
import {
  asus, beach, citilink, eshop, exampleBoard, exampleFacts, exampleLane, exampleMarket, exampleOffer,
  exampleRow, hssl, msi, palit, pny, regard, ruAsOf, ruExamples, ruMarket, source, staples, usAsOf, usExamples, usMarket,
} from './two-market-examples.js';

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Expected ordered delimiters: ${start}, ${end}`);
  return text.slice(a, b);
}
function withoutFooter(document: string): string {
  return document.replace(/<footer class="imprint">[\s\S]*?<\/footer>/, '');
}
function body(document: string): string {
  return between(document, '<body>', '</body>');
}
function visibleText(markup: string): string {
  return markup
    .replace(/<span class="sr">[\s\S]*?<\/span>/g, '')
    .replace(/<[^>]+>/g, '')
    .replaceAll('&#160;', ' ')
    .replace(/\s+/g, ' ').trim();
}

test('one static publication, one engraving, real anchors and independently dated editions', () => {
  const artifact = renderCombinedPriceSheet(exampleFacts());
  const html = artifact.document;
  assert.equal(artifact.offers, 7);
  assert.equal(artifact.asOf, usAsOf);
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.match(html, /<title>Graphics card prices — United States &amp; Moscow \| GPU Price Ledger<\/title>/);
  assert.equal(count(html, '<h1>'), 1);
  assert.equal(count(html, '<svg class="engraving"'), 1);
  assert.equal(count(html, '<main>'), 1);
  assert.equal(count(html, '<footer class="imprint">'), 1);
  assert.match(html, /<nav class="index" aria-label="Markets">/);
  assert.match(html, /href="#us-online">United States/);
  assert.match(html, /href="#ru-moscow" hreflang="ru">Moscow/);
  const us = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  const ru = between(html, 'id="ru-moscow" lang="ru"', '</main>');
  assert.match(visibleText(us), /As of December 20, 2026, 12:45 PM EST/);
  assert.match(visibleText(us), /Checked 10:25 AM EST/);
  assert.match(visibleText(ru), /Данные на 19 декабря 2026, 19:00 МСК/);
  assert.match(visibleText(ru), /Проверено 14:10 МСК/);
  assert.match(us, /Advertised prices per card, not checkout totals\./);
  assert.ok(!ru.includes('checkout'));
  assert.ok(!us.includes(ruAsOf));
  assert.ok(!ru.includes(usAsOf));
  assert.equal(count(html, exampleFacts().generatedAt), 1);
  assert.match(visibleText(html.slice(html.indexOf('<footer'))), /Page generated December 20, 2026, 6:00 PM UTC/);
  assert.doesNotMatch(html, /<script\b|<iframe\b|<link\b|onclick=|role="tab|aria-selected=|Как сравниваем|gap-note|freshUntil/);
});

test('the sparse US matrix is not expanded into a four-shop rectangle', () => {
  const html = renderCombinedPriceSheet(exampleFacts()).document;
  const us = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  const first = between(us, 'id="us-online-board-1"', 'id="us-online-board-2"');
  const second = between(us, 'id="us-online-board-2"', 'id="us-online-board-3"');
  const third = us.slice(us.indexOf('id="us-online-board-3"'));
  assert.equal(count(us, 'class="quote"'), 4);
  assert.equal(count(us, 'class="gap"'), 0);
  assert.equal(count(first, 'class="lane-label"'), 1);
  assert.equal(count(first, 'class="quote"'), 2);
  assert.match(first, /MSI VENTUS 2X OC BLACK PLUS/);
  assert.match(first, /G506T-16V2CBP/);
  assert.match(first, /16 GB · GDDR7/);
  assert.match(first, /Tax excluded/);
  assert.ok(first.indexOf('Beach Audio') < first.indexOf('HSSL Technologies'));
  assert.match(visibleText(first), /\$648\.07/);
  assert.match(visibleText(first), /\$679\.90/);
  assert.doesNotMatch(first, /Staples|ASUS eShop USA/);
  assert.equal(count(second, 'class="quote"'), 1);
  assert.match(second, /PNY OC Dual Fan/);
  assert.match(second, /VCG50608DFXPB1-O/);
  assert.match(second, /Staples/);
  assert.doesNotMatch(second, /Beach Audio|HSSL Technologies|ASUS eShop USA/);
  assert.match(third, /ASUS PRIME OC Edition/);
  assert.match(third, /PRIME-RTX5060-O8G/);
  assert.match(third, /ASUS eShop USA/);
  assert.match(third, /Tax treatment unknown/);
  assert.doesNotMatch(third, /90YV0N10|Staples|HSSL Technologies/);
  assert.equal(count(us, 'Shipping unknown'), 3);
  assert.equal(count(first, 'class="shared-shipping"'), 1);
  assert.equal(count(first, 'class="shipping"'), 0);
  assert.equal(count(second, 'class="shipping"'), 1);
  assert.equal(count(third, 'class="shipping"'), 1);
  assert.doesNotMatch(us, /Sold by|Free shipping|Best price|Winner|Savings/);
});

test('Moscow keeps exact board identity and one genuine gap per missing position', () => {
  const html = renderCombinedPriceSheet(exampleFacts()).document;
  const ru = between(html, 'id="ru-moscow" lang="ru"', '</main>');
  assert.equal(count(ru, 'class="gap"'), 3);
  assert.equal(count(ru, 'class="quote"'), 3);
  assert.equal(count(ru, '<bdi>Ситилинк</bdi>'), 3);
  assert.equal(count(ru, '<bdi>Регард</bdi>'), 3);
  assert.equal(count(ru, 'class="sr">Нет цены'), 3);
  assert.match(ru, /Palit Infinity 2 OC/);
  assert.match(ru, /ASUS Dual OC/);
  assert.match(ru, /Gigabyte Gaming OC/);
  assert.match(ru, /12 ГБ · GDDR6/);
  assert.match(ru, /TEST-PALIT-12GB/);
  assert.match(visibleText(ru), /41 800 ₽/);
  assert.match(ru, /Стоимость доставки неизвестна/);
  assert.match(ru, /Неизвестно, включён ли налог/);
  assert.match(ru, /href="https:\/\/www\.regard\.ru\/product\/palit-rtx3060-infinity-2-oc-12gb"/);
  assert.doesNotMatch(ru, /Продавец:|Нет в наличии|Распродано|https:\/\/www\.citilink/);
});

test('tax lanes remain separate; a tracked gap is outside both, and an empty board stays empty', () => {
  const other = source('fixture-third', 'Third shop', false);
  const lower = exampleOffer(msi, hssl, '40000', 'included');
  const higher = exampleOffer(msi, beach, '50000', 'excluded');
  const us = exampleMarket(usMarket, [
    exampleRow(msi, [beach, hssl, other], [exampleLane(higher), exampleLane(lower)]),
    exampleRow(asus, [{ ...eshop, state: 'tracked-without-eligible-offer' }], []),
  ], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(us)).document;
  const first = between(html, 'id="us-online-board-1"', 'id="us-online-board-2"');
  const last = between(html, 'id="us-online-board-2"', 'id="ru-moscow" lang="ru"');
  assert.equal(count(first, 'class="lane-label"'), 2);
  assert.ok(first.indexOf('Tax excluded') < first.indexOf('Tax included'));
  assert.ok(first.indexOf('$500.00') < first.indexOf('$400.00'));
  assert.equal(count(first, 'Third shop'), 1);
  assert.equal(count(first, 'class="gap"'), 1);
  assert.ok(first.lastIndexOf('</ol>') < first.indexOf('Third shop'));
  assert.equal(count(last, 'class="gap"'), 1);
  assert.match(last, /ASUS eShop USA/);
  assert.doesNotMatch(last, /class="lane"|class="price"|Tax treatment|Checked|Shipping/);
  assert.doesNotMatch(first, /comparison|winner|save /i);
});

test('accepted zero-offer market is dated, not a missing publication or a manual notice', () => {
  const empty = exampleMarket(usMarket, [
    exampleRow(pny, [{ ...staples, state: 'tracked-without-eligible-offer' }], []),
  ], usAsOf);
  const artifact = renderCombinedPriceSheet(exampleFacts(empty));
  const us = between(artifact.document, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  assert.equal(artifact.offers, 3);
  assert.match(us, /No verified prices in this edition\./);
  assert.match(us, /datetime="2026-12-20T17:45:00.000Z"/);
  assert.match(us, /Staples/);
  assert.doesNotMatch(us, /class="price"|checkout totals|Архивный/);
  const emptyRu = exampleMarket(ruMarket, [exampleRow(palit, [citilink, { ...regard, state: 'tracked-without-eligible-offer' }], [])], ruAsOf);
  const both = renderCombinedPriceSheet(exampleFacts(empty, emptyRu));
  assert.equal(both.offers, 0);
  assert.match(both.document, /На эту дату нет цен для сравнения\./);
  assert.equal(count(body(both.document), 'class="gap"'), 3);
  assert.equal(count(body(both.document), 'class="price"'), 0);
  assert.equal(count(body(both.document), '<footer class="imprint">'), 1);
});

test('manual notice is separate, has six archival positions and no operational clock or offers', () => {
  const html = renderManualPriceSheet(manualEdition);
  assert.match(html, /<html lang="ru">/);
  assert.match(html, /Архивный выпуск · 20 декабря 2026/);
  assert.match(html, /На эту дату проверенных цен нет\./);
  assert.equal(count(body(html), 'class="gap"'), 6);
  assert.doesNotMatch(body(html), /<time\b|<footer\b|class="price"|href="https:|#us-online|Проверено|MPN/);
});

test('the edition clock follows the market calendar and the seasonal Eastern abbreviation', () => {
  const summer = marketClock(usMarket, '2026-07-04T04:15:00.000Z');
  assert.match(visibleText(summer.dateline), /July 4, 2026, 12:15 AM EDT/);
  assert.match(visibleText(summer.verification('2026-07-04T03:59:00.000Z')), /July 3, 2026, 11:59 PM EDT/);
  assert.equal(visibleText(summer.verification('2026-07-04T04:10:00.000Z')), '12:10 AM EDT');
  assert.match(summer.verification('2026-07-04T04:10:00.000Z'), /<span class="sr">July 4, 2026, <\/span>/);
  assert.doesNotMatch(summer.verification('2026-07-04T03:59:00.000Z'), /class="sr"/);
  const fall = marketClock(usMarket, '2026-11-01T07:15:00.000Z');
  assert.equal(visibleText(fall.verification('2026-11-01T05:30:00.000Z')), '1:30 AM EDT');
  assert.equal(visibleText(fall.verification('2026-11-01T06:30:00.000Z')), '1:30 AM EST');
  const ru = marketClock(ruMarket, '2026-12-20T21:10:00.000Z');
  assert.match(visibleText(ru.dateline), /21 декабря 2026, 00:10 МСК/);
  assert.match(visibleText(ru.verification('2026-12-20T20:55:00.000Z')), /20 декабря 2026, 23:55 МСК/);
});

test('minor units stay exact, including cents, kopecks, zero shipping and int64-sized amounts', () => {
  const usd = (minor: string) => sheetMoney({ currency: 'USD', minor });
  const rub = (minor: string) => sheetMoney({ currency: 'RUB', minor });
  assert.equal(usd('189980'), '$1,899.80');
  assert.equal(usd('100'), '$1.00');
  assert.equal(usd('1'), '$0.01');
  assert.equal(usd('0'), '$0.00');
  assert.equal(usd('9223372036854775807'), '$92,233,720,368,547,758.07');
  assert.equal(rub('5199000'), '51 990 ₽');
  assert.equal(rub('5199001'), '51 990,01 ₽');
  assert.equal(rub('9223372036854775807'), '92 233 720 368 547 758,07 ₽');
  const offer = { ...exampleOffer(msi, beach, '189980', 'excluded'), shipping: { currency: 'USD', minor: '0' } };
  const us = exampleMarket(usMarket, [exampleRow(msi, [beach], [exampleLane(offer)])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(us)).document;
  assert.match(visibleText(body(html)), /\$1,899\.80/);
  assert.match(html, /Shipping: \$0\.00/);
  assert.match(html, /aria-label="\$1,899\.80 — Beach Audio/);
  assert.match(html, /<span class="amount">\$1,899\.80<\/span>/);
  assert.match(html, /<span class="amount">41&#160;800&#160;₽<\/span>/);
  const huge = { ...offer, price: { ...offer.price, minor: '9223372036854775807' } };
  const hugeUs = exampleMarket(usMarket, [exampleRow(msi, [beach], [exampleLane(huge)])], usAsOf);
  const large = renderCombinedPriceSheet(exampleFacts(hugeUs)).document;
  assert.match(large, /class="amount extended">\$92,<wbr>233,<wbr>/);
  assert.match(large, /<span class="amount-end">758\.07<\/span>/);
  assert.match(visibleText(body(large)), /\$92,233,720,368,547,758\.07/);
});

test('shipping is shared only when every offer in that lane has unknown shipping', () => {
  const a = exampleOffer(msi, beach, '65000', 'excluded');
  const b = exampleOffer(msi, hssl, '67000', 'excluded');
  const known = { ...b, shipping: { minor: '1595', currency: 'USD' } };
  const market = exampleMarket(usMarket, [exampleRow(msi, [beach, hssl], [exampleLane(a, known)])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(market)).document;
  const us = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  assert.equal(count(us, 'class="shared-shipping"'), 0);
  assert.equal(count(us, 'class="shipping"'), 2);
  assert.equal(count(us, 'Shipping unknown'), 1);
  assert.equal(count(us, 'Shipping: $15.95'), 1);
  const first = between(us, '<bdi>Beach Audio</bdi>', '<bdi>HSSL Technologies</bdi>');
  assert.match(first, /Shipping unknown/);
  assert.doesNotMatch(first, /\$15\.95/);
});

test('known shipping amounts remain attached to each quote even when identical', () => {
  const shipping = { minor: '1000', currency: 'USD' };
  const a = { ...exampleOffer(msi, beach, '65000', 'excluded'), shipping };
  const b = { ...exampleOffer(msi, hssl, '67000', 'excluded'), shipping };
  const market = exampleMarket(usMarket, [exampleRow(msi, [beach, hssl], [exampleLane(a, b)])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(market)).document;
  const us = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  assert.equal(count(us, 'Shipping: $10.00'), 2);
  assert.equal(count(us, 'class="shared-shipping"'), 0);
  assert.doesNotMatch(us, /Shipping unknown/);
});

test('many quotes, distinct seller, long MPN and non-RTX identity use the same reading order', () => {
  const longPart = 'ABC-1234567890'.repeat(6);
  const board = exampleBoard('arc-example', 'Example', 'Limited Edition', longPart, 'Intel Arc B580', 12288);
  const sources = Array.from({ length: 6 }, (_, index) => source(`fixture-${index}`, index === 0 ? 'A Very Long Independent Graphics Hardware Store Name' : `Shop ${index}`));
  const offers = sources.map((position, index) => ({
    ...exampleOffer(board, position, String(30000 + index)),
    ...(index === 0 ? { seller: { key: 'different', name: 'Partner & Co.' }, shipping: { minor: '1209', currency: 'USD' } } : {}),
  }));
  const first = offers[0];
  assert.ok(first);
  const us = exampleMarket(usMarket, [exampleRow(board, sources, [exampleLane(first, ...offers.slice(1))])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(us)).document;
  const section = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  assert.equal(count(section, 'class="quote"'), 6);
  assert.equal(count(section, 'class="seller"'), 1);
  assert.match(section, /Sold by <bdi>Partner &amp; Co\.<\/bdi>/);
  assert.match(section, /Shipping: \$12\.09/);
  assert.match(section, /Intel Arc B580/);
  assert.match(section, /12 GB · GDDR7/);
  assert.ok(section.includes(longPart));
  assert.ok(section.indexOf('Independent Graphics') < section.indexOf('class="price"'));
  assert.ok(section.indexOf('class="price"') < section.indexOf('class="details"'));
  assert.doesNotMatch(section, /RTX|GeForce/);
  const radeon = exampleBoard('radeon', 'Example', 'OC', 'RX-A', 'Radeon RX 9070 XT', 16384);
  const amd = exampleMarket(usMarket, [exampleRow(radeon, [{ ...beach, state: 'tracked-without-eligible-offer' }], [])], usAsOf);
  assert.match(renderCombinedPriceSheet(exampleFacts(amd)).document, /Radeon RX 9070 XT/);
});

test('all external price targets are passed through the source-aware link guard; labels are escaped', () => {
  const example = exampleOffer(palit, regard, '120001', 'included');
  for (const url of ['javascript:alert(1)', 'http://www.regard.ru/product/test', 'https://example.org/product/test', 'https://www.regard.ru/product/test#fragment']) {
    assert.equal(safePublicHref(url, 'regard'), null);
    const ru = exampleMarket(ruMarket, [exampleRow(palit, [regard], [exampleLane({ ...example, url })])], ruAsOf);
    assert.throws(() => renderCombinedPriceSheet(exampleFacts(usExamples, ru)), /Unsafe price sheet product link/);
  }
  const odd = source('fixture-odd', 'Example "Shop" <svg onload="x">');
  const board = exampleBoard('escape', 'A&B', 'A < B', 'TEST"><script>bad()</script>', 'Arc A770');
  const offer = { ...exampleOffer(board, odd, '12345'), seller: { key: 'other', name: 'A&B "Seller"' } };
  const us = exampleMarket(usMarket, [exampleRow(board, [odd], [exampleLane(offer)])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(us)).document;
  assert.match(html, /Example &quot;Shop&quot; &lt;svg onload=&quot;x&quot;&gt;/);
  assert.match(html, /TEST&quot;&gt;&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.match(html, /A&amp;B &quot;Seller&quot;/);
  assert.doesNotMatch(html, /<script>|<svg onload=/);
  assert.match(html, /href="https:\/\/fixture-odd\.example\/product\/escape" rel="nofollow noreferrer"/);
  assert.equal(count(body(html), 'rel="nofollow noreferrer"'), 4);
});

test('unsafe US links also fail rendering rather than becoming inert or invented prices', () => {
  const original = exampleOffer(msi, beach, '65000', 'excluded');
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,example',
    'http://fixture-beach.example/product/example-msi',
    'https://user:password@fixture-beach.example/product/example-msi',
    'https://fixture-beach.example/product/example-msi#details',
    'https://fixture-beach.example/product/example-msi\n',
  ]) {
    const us = exampleMarket(usMarket, [exampleRow(msi, [beach], [exampleLane({ ...original, url })])], usAsOf);
    assert.throws(() => renderCombinedPriceSheet(exampleFacts(us)), /Unsafe price sheet product link/);
  }
});

test('rendering does not manufacture a comparison from distinct tax treatments', () => {
  const included = exampleOffer(msi, beach, '70000', 'included');
  const unknown = exampleOffer(msi, hssl, '69000', 'unknown');
  const market = exampleMarket(usMarket, [exampleRow(msi, [beach, hssl], [exampleLane(included), exampleLane(unknown)])], usAsOf);
  const html = renderCombinedPriceSheet(exampleFacts(market)).document;
  const us = between(html, 'id="us-online" lang="en"', 'id="ru-moscow" lang="ru"');
  assert.equal(count(us, 'class="lane-label"'), 2);
  assert.equal(count(us, 'class="shared-shipping"'), 0);
  assert.equal(count(us, 'Shipping unknown'), 2);
  assert.ok(us.indexOf('Tax included') < us.indexOf('Tax treatment unknown'));
  assert.ok(us.indexOf('$700.00') < us.indexOf('$690.00'));
});

test('reviewed memory notation is legible without branching on the GPU product family', () => {
  const base = exampleBoard('memory-example', 'Example', 'Reference', 'REF-001', 'Arc B580', 12288);
  const board = { ...base, config: { ...base.config, memoryType: 'gddr6' } };
  const market = exampleMarket(usMarket, [exampleRow(board, [{ ...beach, state: 'tracked-without-eligible-offer' }], [])], usAsOf);
  assert.match(renderCombinedPriceSheet(exampleFacts(market)).document, /12 GB · GDDR6/);
});

test('references are unique and resolvable, and every linked amount names the board and shop', () => {
  const html = body(renderCombinedPriceSheet(exampleFacts()).document);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const match of html.matchAll(/\saria-labelledby="([^"]+)"/g)) {
    for (const id of (match[1] ?? '').split(' ')) assert.ok(ids.includes(id), `Unresolved label ${id}`);
  }
  for (const match of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(match[1]));
  const anchors = [...html.matchAll(/<a class="price"[^>]*aria-label="([^"]+)"/g)];
  assert.equal(anchors.length, 7);
  for (const link of anchors) assert.match(link[1] ?? '', /View product|Открыть страницу товара/);
  assert.match(anchors[0]?.[1] ?? '', /Beach Audio.*GeForce RTX 5060 Ti.*G506T-16V2CBP/);
  assert.match(html, /<a class="back" href="\/">/);
  assert.equal(count(html, 'class="lane-label"'), 6);
});

test('partial sheet keeps present editions and names the missing markets in a notice', () => {
  const partial = renderCombinedPriceSheet({
    ...exampleFacts(),
    missingMarkets: ['kr-online', 'jp-online'],
  });
  const html = partial.document;
  const notice = between(html, '<p class="notice">', '</p>');
  assert.match(notice, /No accepted publication yet for Korea, Japan\./);
  assert.equal(count(html, '<p class="notice">'), 1);
  assert.equal(partial.offers, 7);
  assert.match(html, /id="us-online"/);
  assert.match(html, /id="ru-moscow"/);
  assert.doesNotMatch(html, /id="kr-online"|id="jp-online"/);
  assert.throws(() => renderCombinedPriceSheet({ ...exampleFacts(), missingMarkets: ['ru-moscow'] }), /missing markets/);
});

test('selector and build clock do not affect substantive HTML; latest edition metadata is independent', () => {
  const facts = exampleFacts();
  const a = renderCombinedPriceSheet(facts);
  const b = renderCombinedPriceSheet({ ...facts, selectedMarketKey: 'ru-moscow' });
  const c = renderCombinedPriceSheet({ ...facts, generatedAt: '2026-12-22T12:00:00.000Z' });
  assert.deepEqual(a, b);
  assert.notEqual(a.document, c.document);
  assert.equal(withoutFooter(a.document), withoutFooter(c.document));
  const newer = { ...ruExamples, asOf: '2026-12-20T17:55:00.000Z' };
  const next = renderCombinedPriceSheet(exampleFacts(usExamples, newer));
  assert.equal(next.asOf, newer.asOf);
  assert.notEqual(withoutFooter(a.document), withoutFooter(next.document));
  assert.throws(() => renderCombinedPriceSheet({ ...facts, markets: [ruExamples, usExamples] }), /market order/);
});

test('production and local public command both require paired delivery; manual output is isolated', async () => {
  const mode = productionPublicSheetMode();
  assert.equal(mode.render, renderCombinedPriceSheet);
  assert.deepEqual(await mode.render(exampleFacts()), renderCombinedPriceSheet(exampleFacts()));
  let called = false;
  await assert.rejects(renderCombinedSheet({
    databaseUrls: { 'ru-moscow': 'postgresql://user@localhost/example', 'us-online': undefined },
    render: (facts) => { called = true; return renderCombinedPriceSheet(facts); },
  }), (error: unknown) => error instanceof PublicSheetDeliveryError);
  assert.equal(called, false);
  const publicCommand = readFileSync('scripts/page-public.ts', 'utf8');
  const manualCommand = readFileSync('scripts/page-manual.ts', 'utf8');
  assert.match(publicCommand, /await renderCombinedSheet\(/);
  assert.match(publicCommand, /marketDatabaseUrlsFromEnv\(/);
  assert.doesNotMatch(publicCommand, /GPU_LEDGER_(?:OTHER_DATABASE_URL|DEPLOYMENT)|DATABASE_URL/);
  assert.match(publicCommand, /productionPublicSheetMode\(\)/);
  assert.doesNotMatch(publicCommand, /manualEdition|portfolio\/shell/);
  assert.match(manualCommand, /renderManualPriceSheet\(manualEdition\)/);
  assert.match(manualCommand, /'manual\.html'/);
  assert.doesNotMatch(manualCommand, /DATABASE_URL|portfolio\/shell|page:sync/);
});

test('manual notice columns and order come from the source registry', () => {
  assert.deepEqual(stores, [{ key: 'citilink', name: 'Ситилинк' }, { key: 'regard', name: 'Регард' }]);
  const manual = body(renderManualPriceSheet(manualEdition));
  assert.equal(count(manual, '<bdi>Ситилинк</bdi>'), 3);
  assert.equal(count(manual, '<bdi>Регард</bdi>'), 3);
  assert.ok(manual.indexOf('<bdi>Ситилинк</bdi>') < manual.indexOf('<bdi>Регард</bdi>'));
  assert.doesNotMatch(manual, /KNS/);
});
