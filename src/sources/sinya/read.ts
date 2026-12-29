import { attr, collapsedVisibleText, findFirst, tagName } from '../us/html.js';
import { shownText } from '../intl/dom.js';
import { jsonLdProduct, type ReadProduct } from '../intl/product-page.js';
import { parseDisplayAmount, parseStructuredAmount } from '../intl/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const h1 = shownText(page, (el) => tagName(el) === 'h1');
  const priceEl = findFirst(page.document, (el) => attr(el, 'id') === 'prod_price');
  const priceAttr = priceEl ? attr(priceEl, 'data-prod_price') ?? null : null;
  const priceText = priceEl ? collapsedVisibleText(priceEl) : '';
  const buy = findFirst(
    page.document,
    (el) => tagName(el) === 'button' && collapsedVisibleText(el).includes('加入購物車'),
  );
  const stockFromPage = buy ? 'in_stock' : null;
  const body = collapsedVisibleText(page.document);
  const regionEvidence = /臺灣\s*\d*\s*高雄市三民區建國二路\s*[\d\s]+號/.exec(body)?.[0] ?? null;
  const hasMpn = (value: string | null): string | null =>
    value !== null && value.toUpperCase().includes(page.route.mpn.toUpperCase()) ? page.route.mpn : null;
  return {
    title: ld.title ?? h1,
    brand: ld.brand,
    productId: [ld.sku],
    mpn: [hasMpn(ld.title), hasMpn(h1)],
    price: [ld.price, parseStructuredAmount(priceAttr, 'TWD'), parseDisplayAmount(priceText, 'TWD')],
    currency: [ld.currency],
    stock: [ld.stock, stockFromPage],
    condition: [ld.condition],
    terms: 'regular',
    tax: 'unknown',
    regionEvidence,
  };
};
