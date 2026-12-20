import assert from 'node:assert/strict';
import test from 'node:test';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { manualEdition, type HistoricalEdition, type PublishedOffer } from '../src/public-page/edition.ts';
import { renderPriceSheet } from '../src/public-page/render.ts';
import { full, lanes, noEligible, partial, stress } from './public-page-examples.ts';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

function all(node: Node, tag: string, className?: string): Element[] {
  const match = 'tagName' in node && node.tagName === tag &&
    (!className || attr(node, 'class')?.split(/\s+/).includes(className));
  const children = 'childNodes' in node ? node.childNodes.flatMap((child) => all(child, tag, className)) : [];
  return match && 'tagName' in node ? [node, ...children] : children;
}

function attr(node: Element, name: string): string | undefined {
  return node.attrs.find((item) => item.name === name)?.value;
}

function text(node: Node): string {
  if ('value' in node) return node.value;
  return 'childNodes' in node ? node.childNodes.map(text).join('') : '';
}

function one(node: Node, tag: string, className?: string): Element {
  const found = all(node, tag, className);
  assert.equal(found.length, 1, `${tag}.${className ?? ''}`);
  return found[0]!;
}

function body(edition: typeof manualEdition | HistoricalEdition): Element {
  return one(parse(renderPriceSheet(edition)), 'body');
}

test('manual sheet: exact reviewed identities, one cut, six honest gaps and no offers', () => {
  const html = renderPriceSheet(manualEdition);
  const document = parse(html);
  const page = one(document, 'body');
  assert.equal(attr(one(document, 'html'), 'lang'), 'ru');
  assert.equal(text(one(page, 'h1')), 'Цены на видеокарты');
  assert.equal(attr(one(page, 'a'), 'href'), '/');
  assert.equal(attr(one(page, 'svg', 'engraving'), 'aria-hidden'), 'true');
  for (const graphic of all(page, 'svg')) {
    assert.equal(attr(graphic, 'aria-hidden'), 'true');
    assert.equal(attr(graphic, 'focusable'), 'false');
  }
  assert.equal(all(document, 'script').length, 0);
  assert.equal(all(document, 'link').length, 0);
  assert.equal(all(document, 'img').length, 0);
  assert.equal(all(document, 'iframe').length, 0);
  for (const use of all(document, 'use')) assert.match(attr(use, 'href')!, /^#gp-/);
  assert.doesNotMatch(html, /fictional-layout-study|Вымышленн|www\.citilink\.ru|www\.regard\.ru/);
  assert.doesNotMatch(text(one(document, 'style')), /@import|url\(\s*['"]?https?:/i);
  assert.equal(attr(one(page, 'time'), 'datetime'), '2026-12-19T21:43:00.000Z');
  assert.match(text(page), /Данные на 20 декабря 2026, 00:43 МСК/);
  assert.match(text(page), /На эту дату проверенных цен нет\./);
  assert.doesNotMatch(text(page), /₽|Страница сформирована|Проверено|HTTP|Neon|сегодня|сейчас/i);
  const identities = all(page, 'h3').map((heading) => [
    text(one(heading, 'span', 'model')), text(one(heading, 'span', 'memory')), text(one(heading, 'span', 'version')),
  ]);
  assert.deepEqual(identities, [
    ['GeForce RTX 3060', '12 ГБ · GDDR6', 'Palit Infinity 2 OC'],
    ['GeForce RTX 5060 Ti', '16 ГБ · GDDR7', 'ASUS Dual OC'],
    ['GeForce RTX 5070 Ti', '16 ГБ · GDDR7', 'Gigabyte Gaming OC'],
  ]);
  const gaps = all(page, 'dl', 'empty');
  assert.equal(gaps.length, 6);
  for (const gap of gaps) {
    assert.match(text(gap), /—Нет цены для сравнения/);
    assert.equal(attr(all(gap, 'span')[0]!, 'aria-hidden'), 'true');
  }
  assert.equal(all(page, 'p', 'gap-note').length, 1);
  assert.equal(all(page, 'footer').length, 0);
  assert.doesNotMatch(text(page), /Указана цена товара/);
  assert.match(text(page), /По нему нельзя судить о наличии товара/);
  assert.deepEqual(all(page, 'dt').map(text), ['Ситилинк', 'Регард', 'Ситилинк', 'Регард', 'Ситилинк', 'Регард']);
});

test('partial historical sheet binds store and board keys, keeps all three clocks and separates zero shipping', () => {
  const page = body(partial);
  const rows = all(page, 'section', 'board');
  assert.equal(rows.length, 3);
  const second = rows[1]!;
  const cells = all(second, 'dl');
  assert.equal(text(one(cells[0]!, 'dt')), 'Ситилинк');
  assert.match(text(cells[0]!), /Нет цены/);
  assert.equal(text(one(cells[1]!, 'dt')), 'Регард');
  const price = one(second, 'a', 'price');
  assert.equal(text(one(price, 'span', 'amount')), '65 432,07 ₽');
  assert.match(attr(price, 'aria-label')!, /5060 Ti.*ASUS Dual OC.*Регард.*Вымышленная/);
  assert.equal(attr(price, 'href'), 'https://www.regard.ru/product/fictional-layout-study-21/');
  assert.match(text(second), /Доставка: 0 ₽/);
  assert.match(text(rows[0]!), /Стоимость доставки неизвестна/);
  assert.equal(all(rows[2]!, 'dl', 'empty').length, 2);
  assert.equal(all(page, 'a', 'price').length, 3);
  assert.equal(all(page, 'svg', 'out').length, 3);
  assert.equal(all(page, 'p', 'verified').length, 3);
  assert.equal(attr(one(price, 'svg'), 'aria-hidden'), 'true');
  assert.equal(all(page, 'time').length, 5);
  assert.match(text(page), /Данные на 16 февраля 2024, 00:20 МСК/);
  assert.match(text(second), /Проверено 15 февраля 2024, 22:07 МСК/);
  assert.match(text(one(page, 'footer')), /Страница сформирована 16 февраля 2024, 04:35 МСК/);
  assert.doesNotMatch(text(page), /проверенных цен нет|сейчас|сегодня|лучшая цена/i);
  assert.equal(all(page, 'p', 'gap-note').length, 1);
});

test('full sheet has six single links, no spurious gaps, exact native amounts and common seller identity', () => {
  const page = body(full);
  assert.equal(all(page, 'a', 'price').length, 6);
  assert.equal(all(page, 'dl', 'empty').length, 0);
  assert.equal(all(page, 'p', 'gap-note').length, 0);
  assert.equal(all(page, 'p', 'seller').length, 0);
  assert.equal(all(page, 'time').length, 8);
  assert.match(text(page), /Указана цена товара на момент проверки/);
  assert.match(text(page), /108 490,35 ₽/);
  assert.match(text(page), /Доставка: 125,50 ₽/);
  assert.match(text(page), /Неизвестно, включён ли налог/);
  assert.match(text(page), /Налог включён/);
  assert.doesNotMatch(text(page), /Прочерк|проверенных цен нет/);
});

test('incompatible lanes remain horizontal subrows; repeated sellers and listings survive in order', () => {
  const page = body(lanes);
  const rows = all(page, 'section', 'board');
  const subrows = all(rows[0]!, 'section', 'line');
  assert.equal(subrows.length, 3);
  assert.deepEqual(subrows.map((row) => all(row, 'dl').map((cell) => all(cell, 'a').length)), [[2, 0], [0, 1], [0, 1]]);
  assert.match(text(one(subrows[0]!, 'h4')), /RUB · Налог включён/);
  assert.match(text(one(subrows[1]!, 'h4')), /RUB · Налог не включён/);
  assert.match(text(one(subrows[2]!, 'h4')), /USD · Неизвестно/);
  for (const row of subrows) {
    assert.equal(text(one(row, 'span', 'lane-terms')), 'Новая карта · обычная цена');
    assert.deepEqual(all(row, 'dt').map(text), ['Ситилинк', 'Регард']);
  }
  assert.match(text(subrows[2]!), /345,67 \$/);
  const pair = all(subrows[0]!, 'a');
  assert.deepEqual(pair.map((link) => text(one(link, 'span', 'amount'))), ['24 123,01 ₽', '24 999 ₽']);
  assert.match(attr(pair[1]!, 'aria-label')!, /предложение 2 из 2/);
  const sameName = all(rows[1]!, 'p', 'seller');
  assert.equal(sameName.length, 2);
  assert.equal(text(sameName[0]!), text(sameName[1]!));
  assert.equal(all(page, 'a', 'price').length, 8);
});

test('zero eligible historical rows do not become a manual notice or a claim of no observations', () => {
  const page = body(noEligible);
  assert.match(text(page), /На эту дату нет цен, которые отвечают условиям сравнения/);
  assert.doesNotMatch(text(page), /проверенных цен нет|наблюдений нет/);
  assert.equal(all(page, 'time').length, 2);
  assert.equal(all(page, 'dl', 'empty').length, 6);
});

function withOffer(change: (offer: PublishedOffer) => PublishedOffer): HistoricalEdition {
  const section = partial.sections[0]!;
  const group = section.groups[0]!;
  return { ...partial, sections: [{ ...section, groups: [{ ...group, offers: [change(group.offers[0]!)] }] }] };
}

test('seller and attributes are escaped; unknown placement and unsafe links fail instead of moving a price', () => {
  const name = 'Тест "><img src=x> & <script>не код</script>';
  const page = body(withOffer((offer) => ({ ...offer, seller: { key: 'different', name } })));
  assert.equal(all(page, 'img').length, 0);
  assert.equal(all(page, 'script').length, 0);
  assert.equal(text(one(page, 'bdi')), name);
  assert.ok(attr(one(page, 'a', 'price'), 'aria-label')!.includes(name));
  assert.throws(() => body(withOffer((offer) => ({ ...offer, url: 'javascript:alert(1)' }))), /Unsafe sheet link/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, url: 'https://www.citilink.ru/product/fictional/' }))), /Unsafe sheet link/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, board: { slug: 'palit-rtx3060-infinity-2-oc-12gb' } }))), /does not belong/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, match: 'config' } as unknown as PublishedOffer))), /does not belong/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, store: { key: 'other' } } as unknown as PublishedOffer))), /does not belong/);
  assert.throws(() => body({ ...partial, sections: [partial.sections[0]!, partial.sections[0]!] }), /repeated/);
  const section = partial.sections[0]!;
  assert.throws(() => body({ ...partial, sections: [{ ...section, groups: [section.groups[0]!, section.groups[0]!] }] }), /Repeated sheet lane/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, price: { ...offer.price, currency: 'USD' } }))), /does not belong/);
  assert.throws(() => body(withOffer((offer) => ({ ...offer, price: { ...offer.price, tax: 'included' } }))), /does not belong/);
});

test('large exact figures, independent shipping currency and translated seller are retained', () => {
  const page = body(stress);
  const price = one(page, 'a', 'price');
  assert.equal(text(one(price, 'span', 'amount')), '123 456 789 012 345,67 ₽');
  assert.equal(text(one(price, 'span', 'money-end')), '345,67 ₽');
  assert.match(text(page), /Доставка: 123,45 €/);
  assert.match(text(one(page, 'bdi')), /МежрегиональныйПоставщик/);
  assert.equal(all(page, 'dl', 'empty').length, 5);
});

test('equal displayed cut and generation minutes remain separate machine instants', () => {
  const page = body({ ...noEligible, generatedAt: '2024-02-15T21:20:39.000Z' });
  const clocks = all(page, 'time');
  assert.equal(clocks.length, 2);
  assert.equal(text(clocks[0]!), text(clocks[1]!));
  assert.notEqual(attr(clocks[0]!, 'datetime'), attr(clocks[1]!, 'datetime'));
  assert.match(text(page), /Данные на 16 февраля 2024, 00:20 МСК/);
  assert.match(text(page), /Страница сформирована 16 февраля 2024, 00:20 МСК/);
});

test('all board and lane accessible references resolve uniquely', () => {
  const page = body(lanes);
  const headings = ['h2', 'h3', 'h4'].flatMap((tag) => all(page, tag));
  const ids = headings.map((heading) => attr(heading, 'id'));
  assert.equal(new Set(ids).size, ids.length);
  for (const section of all(page, 'section')) {
    const references = attr(section, 'aria-labelledby');
    assert.ok(references);
    for (const id of references.split(' ')) assert.ok(ids.includes(id), id);
  }
});
