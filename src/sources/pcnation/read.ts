import { jsonLdProduct, shownText, type ReadProduct, type UsPage } from '../product-page.js';
import { collapsedVisibleText, hasClass, tagName, type DomElement } from '../us/html.js';
import { parseUsdDisplay } from '../us/money.js';

const textIs = (page: UsPage, value: string): string | null =>
  shownText(page, (el) => collapsedVisibleText(el) === value);

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const header = shownText(page, (el) => collapsedVisibleText(el) === `MFG# ${page.route.mpn}`);
  const visibleMpn = header ? header.slice('MFG# '.length) : null;
  const priceText = shownText(
    page,
    (el: DomElement) => hasClass(el, 'text-[34px]') && collapsedVisibleText(el).startsWith('$'),
  );
  const stockText = shownText(
    page,
    (el: DomElement) =>
      hasClass(el, 'font-semibold') && /^(?:out of stock|in stock)$/i.test(collapsedVisibleText(el)),
  );
  const visibleStock =
    stockText === null ? null : /^in stock$/i.test(stockText) ? 'in_stock' : 'out';
  const conditionText = shownText(
    page,
    (el: DomElement) =>
      hasClass(el, 'break-all') && collapsedVisibleText(el) === 'New and Factory Fresh',
  );
  return {
    title: shownText(page, (el) => tagName(el) === 'h1') ?? ld.title,
    brand: ld.brand,
    productId: [ld.sku],
    mpn: [ld.mpn, visibleMpn],
    price: [ld.price, parseUsdDisplay(priceText ?? '')],
    currency: [ld.currency],
    stock: [ld.stock, visibleStock],
    condition: [ld.condition, conditionText?.includes('New') ? 'new' : null],
    terms: 'regular',
    tax: 'unknown',
    usEvidence: textIs(page, '500 Central Ave, Northfield, IL 60093'),
  };
};
