import { jsonLdProduct, shownText, type ReadProduct } from '../product-page.js';
import { collapsedVisibleText, findFirst, hasClass, tagName } from '../us/html.js';
import { parseUsdDisplay } from '../us/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const priceBlock = findFirst(page.document, (el) => hasClass(el, 'purchase-price'));
  const priceEl = priceBlock ? findFirst(priceBlock, (el) => tagName(el) === 'strong') : null;
  const visibleMpn = shownText(
    page,
    (el) => tagName(el) === 'td' && collapsedVisibleText(el) === page.route.mpn,
  );
  const usEl = findFirst(
    page.document,
    (el) =>
      tagName(el) === 'li' &&
      collapsedVisibleText(el) === 'Free standard shipping in the continental U.S.',
  );
  const usEvidence = usEl ? collapsedVisibleText(usEl) : null;
  return {
    title: shownText(page, (el) => tagName(el) === 'h1') ?? ld.title,
    brand: ld.brand,
    productId: [ld.sku, visibleMpn],
    mpn: [visibleMpn],
    price: [ld.price, parseUsdDisplay(priceEl ? collapsedVisibleText(priceEl) : '')],
    currency: [ld.currency],
    stock: [ld.stock],
    condition: [ld.condition],
    terms: 'regular',
    tax: 'unknown',
    usEvidence,
  };
};
