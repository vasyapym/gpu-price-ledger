import { formatMoney } from './money.js';
import { dataModeLabel } from './read-context.js';
import { safePublicHref } from './public-link.js';
import { escapeHtml } from './html.js';
import type { OfferDto, OffersResponseDto } from './query.js';

function renderOffer(offer: OfferDto): string {
  const board = offer.board ? `${offer.board.brand} ${offer.board.variant}` : 'configuration match';
  const price = formatMoney(offer.price.minor, offer.price.currency);
  const shipping = offer.shipping
    ? formatMoney(offer.shipping.minor, offer.shipping.currency)
    : 'unknown';
  const href = safePublicHref(offer.url, offer.store.key);
  const link = href
    ? `<a href="${escapeHtml(href)}" rel="nofollow noopener" target="_blank">open offer</a>`
    : '<span class="muted">Link unavailable</span>';
  return `<tr>
    <td><strong>${escapeHtml(offer.seller.name)}</strong><br><span class="muted">${escapeHtml(offer.store.name)}</span></td>
    <td>${escapeHtml(board)}</td>
    <td class="price">${escapeHtml(price)}</td>
    <td>${escapeHtml(offer.condition)} · ${escapeHtml(offer.terms)}<br><span class="muted">tax: ${escapeHtml(offer.price.tax)} · shipping: ${escapeHtml(shipping)}</span></td>
    <td>${escapeHtml(offer.market.displayName)} (${escapeHtml(offer.market.country)})<br><span class="muted">verified ${escapeHtml(offer.verifiedAt)}</span></td>
    <td>${link}</td>
  </tr>`;
}

export function renderShoppingPage(dto: OffersResponseDto): string {
  const groupsHtml = dto.groups
    .map(
      (group) => `<section class="group">
        <h2>${escapeHtml(group.currency)} · ${escapeHtml(group.condition)} · ${escapeHtml(group.terms)} · tax ${escapeHtml(group.tax)}</h2>
        <table>
          <thead><tr><th>Seller / store</th><th>Board</th><th>Price</th><th>Terms</th><th>Market</th><th>Link</th></tr></thead>
          <tbody>${group.offers.map(renderOffer).join('')}</tbody>
        </table>
      </section>`,
    )
    .join('');
  const warnings = dto.warnings
    .map((warning) => `<p class="warning">${escapeHtml(warning)}</p>`)
    .join('');
  const configTitle = dto.groups[0]?.offers[0]?.config.title ?? 'Configuration';
  const coverageHref = `/coverage?market=${encodeURIComponent(dto.market.key)}`;
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPU Price Ledger — ${escapeHtml(configTitle)} — ${escapeHtml(dto.market.displayName)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1080px; margin: 2rem auto; padding: 0 1rem; color: #1c1c1e; }
    h1 { margin-bottom: .25rem; }
    .muted { color: #666; font-size: .9em; }
    .warning { background: #fff4e5; border: 1px solid #f0b35b; padding: .75rem 1rem; border-radius: 6px; }
    .data-mode { display: inline-block; padding: .1rem .45rem; border-radius: 4px; border: 1px solid currentColor; font-weight: 600; }
    .data-mode.mode-synthetic { color: #8a4b00; background: #fff4e5; }
    .data-mode.mode-saved { color: #1f4f8a; background: #eaf2ff; }
    .data-mode.mode-live { color: #1f6b36; background: #e9f7ee; }
    .summary { background: #f5f5f7; padding: 1rem; border-radius: 6px; margin: 1rem 0; }
    table { width: 100%; border-collapse: collapse; margin: 1rem 0; }
    th, td { text-align: left; padding: .65rem .5rem; border-bottom: 1px solid #e2e2e7; vertical-align: top; }
    th { background: #fafafa; font-size: .85rem; text-transform: uppercase; letter-spacing: .03em; }
    .price { font-weight: 700; white-space: nowrap; }
    .group h2 { margin-top: 2rem; font-size: 1.05rem; }
    footer { margin-top: 2rem; color: #666; font-size: .85rem; }
  </style>
</head>
<body>
  <header>
    <h1>GPU Price Ledger</h1>
    <p class="muted">Snapshot-ledger vertical slice · ${escapeHtml(dto.market.displayName)} (${escapeHtml(dto.market.key)})</p>
  </header>
  ${warnings}
  <div class="summary">
    <strong>${escapeHtml(configTitle)}</strong><br>
    Data mode: <span class="data-mode mode-${escapeHtml(dto.dataMode === 'saved-source-example' ? 'saved' : dto.dataMode === 'synthetic-example' ? 'synthetic' : 'live')}" data-data-mode="${escapeHtml(dto.dataMode)}">${escapeHtml(dataModeLabel(dto.dataMode))}</span>
    (<code>${escapeHtml(dto.dataMode)}</code>) ·
    As of: ${escapeHtml(dto.asOf)} · Comparison: ${escapeHtml(dto.comparisonLevel)}<br>
    Market: ${escapeHtml(dto.market.displayName)} (${escapeHtml(dto.market.country)}${dto.market.region ? `, ${escapeHtml(dto.market.region)}` : ''})<br>
    Market: ${dto.coverage.configuredSources} enabled source${dto.coverage.configuredSources === 1 ? '' : 's'}, ${dto.coverage.publishedSources} with an accepted snapshot. This comparison: ${dto.coverage.freshSources} source${dto.coverage.freshSources === 1 ? '' : 's'} with eligible offers, ${dto.coverage.eligibleSellers} eligible seller${dto.coverage.eligibleSellers === 1 ? '' : 's'}.<br>
    Sources: ${dto.coverage.publishedSources} published / ${dto.coverage.configuredSources} configured ·
    ${dto.coverage.freshSources} fresh · Eligible sellers: ${dto.coverage.eligibleSellers} ·
    <a href="${escapeHtml(coverageHref)}">Operational coverage</a>
  </div>
  ${groupsHtml || '<p>No eligible offers.</p>'}
  <footer>Prices are observed quotes; tax/shipping may be unknown. Eligible offers are new, regular terms, in stock, priced, carry a valid public link and are verified within 36 hours. Links go to the observed seller offer.</footer>
</body>
</html>`;
}
