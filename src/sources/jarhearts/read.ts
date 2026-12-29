import { jsonLdProduct, shownText, type ReadProduct } from '../product-page.js';
import { collapsedVisibleText, findFirst, hasClass, tagName } from '../us/html.js';
import { parseUsdDisplay } from '../us/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const summary = findFirst(page.document, (el) => hasClass(el, 'entry-summary'));
  const priceEl = summary ? findFirst(summary, (el) => hasClass(el, 'price')) : null;
  const stockEl = summary ? findFirst(summary, (el) => hasClass(el, 'stock')) : null;
  const skuText = shownText(page, (el) => hasClass(el, 'sku'));
  const mpnText = shownText(page, (el) => collapsedVisibleText(el) === page.route.mpn);
  const conditionEl = findFirst(
    page.document,
    (el) => tagName(el) === 'li' && /^Condition:\s*(?:New|Used|Refurbished)$/i.test(collapsedVisibleText(el)),
  );
  const conditionText = conditionEl ? collapsedVisibleText(conditionEl) : null;
  const condition =
    conditionText === null
      ? null
      : /new$/i.test(conditionText)
        ? 'new'
        : /used$/i.test(conditionText)
          ? 'used'
          : /refurbished$/i.test(conditionText)
            ? 'refurbished'
            : null;
  const stockText = stockEl ? collapsedVisibleText(stockEl) : null;
  const stock =
    stockText === null
      ? null
      : /^in stock$/i.test(stockText)
        ? 'in_stock'
        : /^out of stock$/i.test(stockText)
          ? 'out'
          : null;
  const addressEl = findFirst(
    page.document,
    (el) => tagName(el) === 'p' && collapsedVisibleText(el).includes('Houston, TX 77023'),
  );
  const usEvidence = addressEl ? collapsedVisibleText(addressEl) : null;
  return {
    title: shownText(page, (el) => tagName(el) === 'h1') ?? ld.title,
    brand: ld.brand,
    productId: [ld.sku, skuText],
    mpn: [ld.mpn, mpnText],
    price: [ld.price, parseUsdDisplay(priceEl ? collapsedVisibleText(priceEl) : '')],
    currency: [ld.currency],
    stock: [ld.stock, stock],
    condition: [ld.condition, condition],
    terms: 'regular',
    tax: 'unknown',
    usEvidence,
  };
};
