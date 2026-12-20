import { escapeHtml as esc } from '../domain/html.js';
import { formatMoney } from '../domain/money.js';
import { safePublicHref } from '../domain/public-link.js';
import { boards, market, stores, type Board, type Store } from './catalog.js';
import type { Edition, PublishedGroup, PublishedOffer } from './edition.js';
import { engraving } from './engraving.js';
import { styles } from './styles.js';

const moscowTime = new Intl.DateTimeFormat('ru-RU', {
  timeZone: market.tz, day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function time(iso: string): string {
  const parts = moscowTime.formatToParts(new Date(iso));
  const part = (name: Intl.DateTimeFormatPartTypes) => {
    const value = parts.find((item) => item.type === name)?.value;
    if (!value) throw new Error(`Missing Moscow time component: ${name}`);
    return value;
  };
  const date = `${part('day')} ${part('month')} ${part('year')}`;
  const clock = `${part('hour')}:${part('minute')} МСК`;
  return `<time datetime="${esc(iso)}">${esc(date)}, <span class="clock">${esc(clock)}</span></time>`;
}

const taxes = {
  included: 'Налог включён',
  excluded: 'Налог не включён',
  unknown: 'Неизвестно, включён ли налог',
} as const;

const backMark = `<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17 10H3M9 4L3 10L9 16"/></svg>`;
const outwardMark = `<svg class="out" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13L13 3M4 3H13V12"/></svg>`;

function laneName(group: PublishedGroup): string {
  return `${group.currency} · ${taxes[group.tax]}`;
}

/** Keep the fractional part and currency with the final group of digits.
 * Very long exact amounts can still break at thousands separators. */
function amountMarkup(amount: string): string {
  const currencyBreak = amount.lastIndexOf(' ');
  const lastGroup = amount.lastIndexOf(' ', currencyBreak - 1) + 1;
  return `${esc(amount.slice(0, lastGroup))}<span class="money-end">${esc(amount.slice(lastGroup))}</span>`;
}

/** Assert display placement, not provenance or shopping eligibility. */
function sectionsByBoard(edition: Edition): Map<string, readonly PublishedGroup[]> {
  const rows = new Map<string, readonly PublishedGroup[]>();
  if (edition.kind === 'manual') return rows;
  if (edition.marketKey !== market.key) throw new Error('Unexpected sheet market');
  for (const { scope, groups } of edition.sections) {
    const board = boards.find((item) => item.boardSlug === scope.boardSlug && item.configSlug === scope.configSlug);
    if (!board || scope.comparisonLevel !== 'board' || rows.has(scope.boardSlug)) {
      throw new Error('Unknown or repeated sheet board scope');
    }
    const lanes = new Set<string>();
    for (const group of groups) {
      if (group.condition !== 'new' || group.terms !== 'regular' || !group.offers.length) {
        throw new Error('Unexpected sheet lane');
      }
      const lane = JSON.stringify([group.currency, group.tax, group.condition, group.terms]);
      if (lanes.has(lane)) throw new Error('Repeated sheet lane');
      lanes.add(lane);
      for (const offer of group.offers) {
        if (offer.match !== 'board' || offer.board?.slug !== board.boardSlug ||
            offer.config.slug !== board.configSlug || offer.marketKey !== market.key ||
            !stores.some((store) => store.key === offer.store.key) ||
            offer.price.currency !== group.currency || offer.price.tax !== group.tax) {
          throw new Error('Offer does not belong to this sheet position');
        }
      }
    }
    rows.set(board.boardSlug, groups);
  }
  return rows;
}

function identity(board: Board, id: string): string {
  const split = board.model.lastIndexOf('RTX');
  const model = `${esc(board.model.slice(0, split))}<span class="model-tail">${esc(board.model.slice(split))}</span>`;
  return `<h3 class="identity" id="${id}"><span class="model-line"><span class="model">${model}</span> <span class="memory">${esc(board.memory)}</span></span> <span class="version">${esc(board.version)}</span></h3>`;
}

function quote(offer: PublishedOffer, board: Board, store: Store, group: PublishedGroup, index: number, count: number): string {
  // Defense in depth for markup only. The caller has already approved the product route.
  const href = safePublicHref(offer.url, store.key);
  if (!href) throw new Error('Unsafe sheet link');
  const amount = formatMoney(offer.price.minor, offer.price.currency);
  const distinct = offer.seller.key !== store.key;
  const seller = distinct ? `, продавец ${offer.seller.name}` : '';
  const listing = count > 1 ? `, предложение ${index + 1} из ${count}` : '';
  const label = `${amount} — ${board.model}, ${board.memory}, ${board.version}, ${store.name}${seller}${listing}. ${group.currency}. ${taxes[group.tax]}. Открыть страницу товара`;
  const shipping = offer.shipping === null
    ? 'Стоимость доставки неизвестна'
    : `Доставка: ${formatMoney(offer.shipping.minor, offer.shipping.currency)}`;
  return `<li class="quote">
  <a class="price" href="${esc(href)}" rel="nofollow noreferrer" aria-label="${esc(label)}"><span class="amount">${amountMarkup(amount)}</span>${outwardMark}</a>
  <div class="details">
    ${distinct ? `<p class="seller">Продавец: <bdi>${esc(offer.seller.name)}</bdi></p>` : ''}
    <p class="verified">Проверено ${time(offer.verifiedAt)}</p>
    <p>${esc(shipping)}</p>
  </div>
</li>`;
}

function position(board: Board, store: Store, group: PublishedGroup | undefined): string {
  const offers = group?.offers.filter((offer) => offer.store.key === store.key) ?? [];
  const empty = !group || !offers.length;
  const value = empty
    ? '<span aria-hidden="true">—</span><span class="sr">Нет цены для сравнения</span>'
    : `<ol class="quotes" role="list">${offers.map((offer, index) => quote(offer, board, store, group, index, offers.length)).join('')}</ol>`;
  return `<dl class="position${empty ? ' empty' : ''}"><dt>${esc(store.name)}</dt><dd>${value}</dd></dl>`;
}

function boardRow(board: Board, groups: readonly PublishedGroup[], index: number): string {
  const id = `board-${index + 1}`;
  const title = identity(board, id);
  const cells = (group: PublishedGroup | undefined) => stores.map((store) => position(board, store, group)).join('');
  if (groups.length > 1) {
    const lanes = groups.map((group, lane) => {
      const laneId = `${id}-lane-${lane + 1}`;
      return `<section class="line" aria-labelledby="${id} ${laneId}"><h4 class="lane-label" id="${laneId}">${esc(laneName(group))}<span class="lane-terms">Новая карта · обычная цена</span></h4>${cells(group)}</section>`;
    });
    return `<section class="board multiple" aria-labelledby="${id}">${title}${lanes.join('')}</section>`;
  }
  const group = groups[0];
  const first = group ? `<div class="board-heading">${title}<p class="lane-label">${esc(laneName(group))}</p></div>` : title;
  return `<section class="board" aria-labelledby="${id}"><div class="line${group ? '' : ' only-gaps'}">${first}${cells(group)}</div></section>`;
}

export function renderPriceSheet(edition: Edition): string {
  const rows = sectionsByBoard(edition);
  const groups = boards.map((board) => rows.get(board.boardSlug) ?? []);
  const hasPrices = groups.some((row) => row.length > 0);
  const hasGaps = groups.some((row) => !row.length || row.some((group) =>
    stores.some((store) => !group.offers.some((offer) => offer.store.key === store.key)),
  ));
  const statement = edition.kind === 'manual'
    ? 'На эту дату проверенных цен нет.'
    : hasPrices ? '' : 'На эту дату нет цен, которые отвечают условиям сравнения.';
  const gaps = hasGaps
    ? '<p class="gap-note">Прочерк означает, что нет цены для сравнения. По нему нельзя судить о наличии товара.</p>'
    : '';
  const generated = edition.kind === 'historical'
    ? `<footer class="imprint">Страница сформирована ${time(edition.generatedAt)}</footer>`
    : '';
  const priceCaveat = hasPrices
    ? 'Указана цена товара на момент проверки, а не итоговая стоимость с доставкой.'
    : 'Цена товара и итоговая стоимость с доставкой могут отличаться.';
  const description = edition.kind === 'manual'
    ? 'Три модели видеокарт в Москве: Ситилинк и Регард. На 20 декабря 2026 года, 00:43 МСК, проверенных цен нет.'
    : hasPrices
      ? 'Цены на три модели видеокарт в Москве по данным на момент проверки. Сравниваются одинаковые версии карт.'
      : 'Три модели видеокарт в Москве. На дату среза нет цен, которые отвечают условиям сравнения.';
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${esc(description)}">
<meta name="referrer" content="no-referrer">
<title>Цены на видеокарты в Москве — GPU Price Ledger</title>
<style>${styles}</style>
</head>
<body>
<div class="sheet">
  <header class="folio">
    <a class="back" href="/">${backMark}В портфолио</a>
    <span class="signature" lang="en">GPU Price Ledger</span>
  </header>
  <main>
    <header class="plate">
      <div class="heading">
        <h1>Цены на видеокарты</h1>
        <p class="dateline"><span class="city">${market.name}</span><span>Данные на ${time(edition.asOf)}</span></p>
        ${statement ? `<p class="statement">${statement}</p>` : ''}
      </div>
      ${engraving}
    </header>
    <section class="comparison" aria-labelledby="compare">
      <h2 class="sr" id="compare">Сравнение по магазинам</h2>
      <div class="column-head" aria-hidden="true"><span>Видеокарта</span>${stores.map((store) => `<span>${esc(store.name)}</span>`).join('')}</div>
      ${boards.map((board, index) => boardRow(board, rows.get(board.boardSlug) ?? [], index)).join('\n      ')}
    </section>
    ${gaps}
    <section class="method" aria-labelledby="method-title">
      <h2 id="method-title">Как сравниваем</h2>
      <p>Сравниваем одинаковые версии новых видеокарт для настольных ПК в Москве. Учитываем обычную цену, если магазин указал, что товар в наличии. Между проверкой и срезом должно пройти меньше 36 часов.</p>
      <p>Это выборка, а не весь рынок. ${priceCaveat} Цены и наличие могут измениться.</p>
    </section>
  </main>${generated ? `\n  ${generated}` : ''}
</div>
</body>
</html>
`.replace(/[ \t]+$/gm, '');
}
