import { jsonLdProduct, shownText, type ReadProduct } from '../product-page.js';
import { attr, collapsedVisibleText, tagName, type DomElement } from '../us/html.js';
import { parseUsdDisplay } from '../us/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const priceText = shownText(page, (el: DomElement) => attr(el, 'data-price-type') === 'finalPrice');
  const stockText = shownText(page, (el: DomElement) => attr(el, 'id') === 'az-avail-state');
  const phone = shownText(page, (el) => collapsedVisibleText(el) === '800-511-7525');
  const pickup = shownText(page, (el) => collapsedVisibleText(el) === 'Free pickup in Frisco, TX');
  const stock =
    stockText && /\b(?:out of stock|unavailable|not available)\b/i.test(stockText)
      ? 'out'
      : stockText &&
          !/\b(?:backorder|pre-?order)\b/i.test(stockText) &&
          /\b(?:in stock|available)\b/i.test(stockText)
        ? 'in_stock'
        : null;
  return {
    title: shownText(page, (el) => tagName(el) === 'h1') ?? ld.title,
    brand: ld.brand,
    productId: [ld.sku],
    mpn: [ld.mpn],
    price: [ld.price, parseUsdDisplay(priceText ?? '')],
    currency: [ld.currency],
    stock: [ld.stock, stock],
    condition: [ld.condition],
    terms: 'regular',
    tax: 'unknown',
    usEvidence: phone && pickup ? `${pickup}; ${phone}` : null,
  };
};
