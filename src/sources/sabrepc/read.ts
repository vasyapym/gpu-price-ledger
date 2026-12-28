import { normalizeMpn } from '../../domain/identity.js';
import { shownText, type ReadProduct, type UsPage } from '../product-page.js';
import { attr, collapsedVisibleText, metaContents, tagName, type DomElement } from '../us/html.js';
import { parseStructuredUsd, parseUsdDisplay } from '../us/money.js';

interface SabreState {
  readonly mpn: string;
  readonly condition: unknown;
  readonly inventory: unknown;
  readonly price: unknown;
  readonly manufacturer?: unknown;
  readonly description?: unknown;
}

function productState(page: UsPage): SabreState | null {
  const script = page.inert.scripts.find((entry) => entry.id === 'ng-state');
  if (!script) return null;
  let state: unknown;
  try {
    state = JSON.parse(script.text);
  } catch {
    return null;
  }
  const found: SabreState[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (
      typeof record['mpn'] === 'string' &&
      'condition' in record &&
      'inventory' in record &&
      'price' in record
    ) {
      if (normalizeMpn(record['mpn']) === normalizeMpn(page.route.mpn)) {
        found.push(record as unknown as SabreState);
      }
      return;
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(state);
  const first = found[0];
  if (!first) return null;
  return found.every((item) => JSON.stringify(item) === JSON.stringify(first)) ? first : null;
}

export const read: ReadProduct = (page) => {
  const state = productState(page);
  const metaMpnRaw = metaContents(page.document, 'mpn')[0] ?? null;
  const metaMpn = metaMpnRaw?.startsWith('mpn:') ? metaMpnRaw.slice('mpn:'.length) : null;
  const sku = metaContents(page.document, 'sku')[0] ?? null;
  const metaPrice = parseStructuredUsd(metaContents(page.document, 'price')[0] ?? null);
  const visiblePriceText = shownText(
    page,
    (el: DomElement) => attr(el, 'id') === 'product-listing-price-text',
  );
  const stockText = shownText(
    page,
    (el) => /^(?:out of stock|in stock)$/i.test(collapsedVisibleText(el)),
  );
  const visibleStock =
    stockText === null ? null : /^in stock$/i.test(stockText) ? 'in_stock' : 'out';
  const hours = shownText(page, (el) => collapsedVisibleText(el) === 'Mon - Fri 9am - 5:30pm PST');
  const phone = shownText(page, (el) => collapsedVisibleText(el) === '408.914.8196');
  const inventory = typeof state?.inventory === 'number' ? state.inventory : null;
  const inventoryStock = inventory === null ? null : inventory > 0 ? 'in_stock' : 'out';
  const conditionRaw = typeof state?.condition === 'string' ? state.condition.trim().toLowerCase() : null;
  const condition = conditionRaw === 'new' ? 'new' : null;
  return {
    title:
      shownText(page, (el) => tagName(el) === 'h1') ??
      (typeof state?.description === 'string' ? state.description : null),
    brand: typeof state?.manufacturer === 'string' ? state.manufacturer : null,
    productId: [sku],
    mpn: [metaMpn, typeof state?.mpn === 'string' ? state.mpn : null],
    price: [metaPrice, parseUsdDisplay(visiblePriceText ?? ''), parseStructuredUsd(state?.price ?? null)],
    currency: [visiblePriceText?.startsWith('$') ? 'USD' : null],
    stock: [inventoryStock, visibleStock],
    condition: [condition],
    terms: 'regular',
    tax: 'unknown',
    usEvidence: phone && hours ? `${phone}; ${hours}` : null,
  };
};
