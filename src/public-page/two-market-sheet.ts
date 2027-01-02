import { escapeHtml as esc } from '../domain/html.js';
import { safePublicHref } from '../domain/public-link.js';
import { boards, market as manualMarket, stores } from './catalog.js';
import type { CombinedSheetFacts, PublicSheetArtifact } from './combined-sheet.js';
import { MARKETS, MARKET_KEYS } from '../markets.js';
import type { manualEdition } from './edition.js';
import { engraving } from './engraving.js';
import type { BoardProjection, MarketProjection, OfferFact, OfferLane } from './market-projection.js';
import { generatedTime, manualDate, marketClock, printedAmount, sheetMoney } from './sheet-format.js';
import { boardLabel, copy, type BoardLabel } from './sheet-labels.js';
import { sheetStyles } from './sheet-styles.js';

const backMark = `<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17 10H3M9 4L3 10L9 16"/></svg>`;
const outwardMark = `<svg class="out" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13L13 3M4 3H13V12"/></svg>`;

interface EditionContext {
  readonly projection: MarketProjection;
  readonly words: (typeof copy)[keyof typeof copy];
  readonly clock: ReturnType<typeof marketClock>;
}

function identity(label: BoardLabel, id: string): string {
  const part = label.mpn
    ? `<p class="part"><span class="part-key" lang="en">MPN</span> <bdi>${esc(label.mpn)}</bdi></p>`
    : '';
  return `<header class="identity">
  <h3 id="${id}"><span class="model-line"><span class="model">${esc(label.model)}</span> <span class="memory">${esc(label.memory)}</span></span> <span class="variant">${esc(label.version)}</span></h3>
  ${part}
</header>`;
}

function priceLink(offer: OfferFact, label: BoardLabel, context: EditionContext): string {
  const { words } = context;
  // The projection has bound this offer to its reviewed product. Never substitute a shop homepage.
  const href = safePublicHref(offer.url, offer.store.key);
  if (!href) throw new Error('Unsafe price sheet product link');
  const seller = offer.seller.key === offer.store.key ? '' : `, ${words.seller} ${offer.seller.name}`;
  const amount = sheetMoney(offer.price);
  const description = `${amount} — ${offer.store.name}${seller}. ${label.model}, ${label.memory}, ${label.version}, ${label.mpn}. ${offer.price.currency} · ${words.taxes[offer.price.tax]}. ${words.product}`;
  const amountClass = amount.length > 12 ? 'amount extended' : 'amount';
  return `<a class="price" href="${esc(href)}" rel="nofollow noreferrer" aria-label="${esc(description)}"><span class="${amountClass}">${printedAmount(offer.price)}</span>${outwardMark}</a>`;
}

function quote(offer: OfferFact, label: BoardLabel, context: EditionContext, sharedShipping: boolean): string {
  const { words, clock } = context;
  const seller = offer.seller.key === offer.store.key
    ? ''
    : `<p class="seller">${words.seller} <bdi>${esc(offer.seller.name)}</bdi></p>`;
  const shipping = sharedShipping
    ? ''
    : `<span class="shipping">${esc(offer.shipping === null
      ? words.shippingUnknown
      : `${words.shipping}: ${sheetMoney(offer.shipping)}`)}</span>`;
  return `<li class="quote">
  <div class="quote-line">
    <div class="merchant"><bdi>${esc(offer.store.name)}</bdi>${seller}</div>
    ${priceLink(offer, label, context)}
  </div>
  <p class="details"><span class="checked">${words.checked} ${clock.verification(offer.verifiedAt)}</span>${shipping}</p>
</li>`;
}

function laneMarkup(lane: OfferLane, label: BoardLabel, context: EditionContext, id: string): string {
  const treatment = context.words.taxes[lane.tax];
  // A shared unknown is printed once, immediately beside the lane terms. Known
  // amounts and mixed shipping states always stay with their individual offers.
  const sharedShipping = lane.offers.length > 1 && lane.offers.every((offer) => offer.shipping === null);
  const shared = sharedShipping
    ? `<span class="shared-shipping">${context.words.shippingUnknown}</span>`
    : '';
  return `<div class="lane">
  <h4 id="${id}" class="lane-label"><span class="lane-terms"><span class="currency">${esc(lane.currency)}</span> <span class="separator" aria-hidden="true">·</span> ${esc(treatment)}</span>${shared}</h4>
  <ol class="quotes" role="list" aria-labelledby="${id}">${lane.offers.map((offer) => quote(offer, label, context, sharedShipping)).join('\n')}</ol>
</div>`;
}

function gapList(names: readonly string[], noPrice: string): string {
  if (!names.length) return '';
  const positions = names.map((name) => `<li class="gap"><bdi>${esc(name)}</bdi><span class="dash" aria-hidden="true">—</span><span class="sr">${esc(noPrice)}</span></li>`);
  return `<ul class="gaps" role="list">${positions.join('')}</ul>`;
}

function boardMarkup(row: BoardProjection, context: EditionContext, index: number): string {
  const { market } = context.projection;
  const label = boardLabel(row.board, market);
  const id = `${market.key}-board-${index + 1}`;
  const lanes = row.lanes.map((lane, laneIndex) => laneMarkup(lane, label, context, `${id}-lane-${laneIndex + 1}`));
  const missing = row.sources
    .filter((source) => source.state === 'tracked-without-eligible-offer')
    .map((source) => source.storeName);
  return `<section class="board${row.classification === 'empty' ? ' unpriced' : ''}" aria-labelledby="${id}">
  ${identity(label, id)}
  <div class="listings">${lanes.join('\n')}${gapList(missing, context.words.noPrice)}</div>
</section>`;
}

function marketMarkup(projection: MarketProjection): string {
  const { market, asOf } = projection;
  const words = copy[market.key];
  const clock = marketClock(market, asOf);
  const context: EditionContext = { projection, words, clock };
  const qualifier = market.key === 'us-online' && projection.offerCount > 0
    ? '<p class="qualifier">Advertised prices per card, not checkout totals.</p>'
    : '';
  const statement = projection.offerCount === 0 ? `<p class="statement">${words.empty}</p>` : '';
  const id = market.key;
  return `<section class="edition" id="${id}" lang="${words.language}" aria-labelledby="${id}-title" tabindex="-1">
  <header class="edition-head">
    <div class="edition-line"><h2 id="${id}-title">${esc(market.displayName)}</h2>
      <p class="dateline">${words.asOf} ${clock.dateline}</p></div>
    ${qualifier}${statement}
  </header>
  <div class="ledger">${projection.boards.map((board, index) => boardMarkup(board, context, index)).join('\n')}</div>
</section>`;
}

interface PageParts {
  readonly language: 'en' | 'ru';
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly index: string;
  readonly content: string;
  readonly footer: string;
}

function page(parts: PageParts): string {
  const back = parts.language === 'en' ? 'Portfolio' : 'В портфолио';
  return `<!doctype html>
<html lang="${parts.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${esc(parts.description)}">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0b1317">
<title>${esc(parts.title)}</title>
<style>${sheetStyles}</style>
</head>
<body>
<div class="sheet">
  <header class="folio">
    <a class="back" href="/">${backMark}${back}</a>
    <span class="signature" lang="en">GPU Price Ledger</span>
  </header>
  <main>
    <header class="plate">
      <div class="heading"><h1>${esc(parts.heading)}</h1>${parts.index}</div>
      ${engraving}
    </header>
    ${parts.content}
  </main>
  ${parts.footer}
</div>
</body>
</html>
`.replace(/[ \t]+$/gm, '');
}

function missingNotice(keys: readonly string[]): string {
  if (keys.length === 0) return '';
  const names = keys.map((key) => {
    const market = MARKETS.find((item) => item.key === key);
    return key === 'ru-moscow' ? 'Moscow' : market?.displayName ?? key;
  });
  return `<p class="notice">No accepted publication yet for ${names.map(esc).join(', ')}.</p>`;
}

/** The composition seam supplies accepted historical projections in canonical market order. */
export function renderCombinedPriceSheet(facts: CombinedSheetFacts): PublicSheetArtifact {
  const markets = facts.markets;
  if (
    markets.length === 0 ||
    markets.some((market, index) => index > 0 && MARKET_KEYS.indexOf(market.market.key) <= MARKET_KEYS.indexOf(markets[index - 1]!.market.key)) ||
    markets.some((market) => !MARKET_KEYS.includes(market.market.key))
  ) {
    throw new Error('Unexpected market order for the price sheet');
  }
  const missingSet = new Set(facts.missingMarkets ?? []);
  if (
    [...missingSet].some((key) => !MARKET_KEYS.includes(key) || markets.some((market) => market.market.key === key))
  ) {
    throw new Error('Unexpected missing markets for the price sheet');
  }
  const missing = MARKET_KEYS.filter((key) => missingSet.has(key));
  const index = `<nav class="index" aria-label="Markets">${markets
    .map(
      (market) =>
        `<a href="#${market.market.key}"${market.market.key === 'ru-moscow' ? ' hreflang="ru"' : ''}>${esc(market.market.key === 'ru-moscow' ? 'Moscow' : market.market.displayName)}</a>`,
    )
    .join('<span aria-hidden="true">/</span>')}</nav>`;
  const twoMarket = markets.length === 2 && markets[0]!.market.key === 'us-online' && markets[1]!.market.key === 'ru-moscow';
  const names = markets.map((market) => market.market.displayName);
  const title = twoMarket
    ? 'Graphics card prices — United States & Moscow | GPU Price Ledger'
    : `Graphics card prices — ${names.join(', ')} | GPU Price Ledger`;
  const description = twoMarket
    ? 'Check US and Moscow graphics card prices by manufacturer part number, with direct store links and the local time each price was verified.'
    : 'Check graphics card prices by manufacturer part number across editions, with direct store links and the local time each price was verified.';
  const document = page({
    language: 'en',
    title,
    description,
    heading: 'Graphics card prices',
    index,
    content: `${missingNotice(missing)}${markets.map(marketMarkup).join('\n')}`,
    footer: `<footer class="imprint">Page generated ${generatedTime(facts.generatedAt)}</footer>`,
  });
  // Commit metadata is the latest contributing edition, never a shared market dateline.
  const asOf = markets
    .map((market) => market.asOf)
    .reduce((latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest));
  const offers = markets.reduce((total, market) => total + market.offerCount, 0);
  return { document, asOf, offers };
}

/** A separately invoked archival notice. It cannot accept offers or a generation timestamp. */
export function renderManualPriceSheet(edition: typeof manualEdition): string {
  const locations = stores.map((store) => store.name);
  const rows = boards.map((board, index) => {
    const id = `manual-board-${index + 1}`;
    return `<section class="board unpriced" aria-labelledby="${id}">
  ${identity({ model: board.model, memory: board.memory, version: board.version, mpn: '' }, id)}
  <div class="listings">${gapList(locations, copy['ru-moscow'].noPrice)}</div>
</section>`;
  });
  const date = manualDate(edition.asOf, manualMarket.tz);
  return page({
    language: 'ru',
    title: 'Цены на видеокарты в Москве — GPU Price Ledger',
    description: 'Архивный выпуск о ценах на видеокарты в Москве. Проверенных цен нет.',
    heading: 'Цены на видеокарты',
    index: '',
    content: `<section class="edition" lang="ru" aria-labelledby="manual-title">
  <header class="edition-head">
    <div class="edition-line"><h2 id="manual-title">${manualMarket.name}</h2><p class="dateline">Архивный выпуск · ${date}</p></div>
    <p class="statement">На эту дату проверенных цен нет.</p>
  </header>
  <div class="ledger">${rows.join('\n')}</div>
</section>`,
    footer: '',
  });
}
