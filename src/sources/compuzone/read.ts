import { attr, collapsedVisibleText, findFirst, hasClass } from '../us/html.js';
import { parseDisplayAmount, parseStructuredAmount } from '../intl/money.js';
import { collectJsonLdProducts, nonBlank, parseJsonLdScripts } from '../us/structured.js';
import type { ReadProduct } from '../intl/product-page.js';
import type { Stock } from '../../domain/adapter.js';

export const read: ReadProduct = (page) => {
  const roots = parseJsonLdScripts(page.inert, page.issues);
  const products = collectJsonLdProducts(roots);
  if (products.length !== 1) {
    page.issues.push({
      code: 'STRUCTURE_UNRECOGNIZED',
      severity: 'row',
      locator: 'jsonld:Product',
      detail: `expected one Product, found ${products.length}`,
    });
  }
  const product = products[0] ?? {};
  const title = nonBlank(product['name']);
  const sku = nonBlank(product['sku'], 128);
  const gtin = nonBlank(typeof product['gtin13'] === 'number' ? String(product['gtin13']) : product['gtin13'], 32);
  const priceEl = findFirst(page.document, (el) => hasClass(el, 'price_real'));
  const priceText = priceEl ? collapsedVisibleText(priceEl) : '';
  const totalEl = findFirst(page.document, (el) => attr(el, 'id') === 'change_price_1');
  const totalText = totalEl ? collapsedVisibleText(totalEl) : '';
  const stockEl = findFirst(page.document, (el) => attr(el, 'id') === 'PrdStock');
  const stockValue = stockEl ? attr(stockEl, 'value') ?? null : null;
  const stockNum = stockValue !== null && /^\d+$/.test(stockValue) ? Number(stockValue) : null;
  const stockFromField = stockNum === null ? null : stockNum > 0 ? 'in_stock' : 'out';
  const buyEl = findFirst(page.document, (el) => (attr(el, 'onclick') ?? '').includes('basket_insert_direct'));
  const stockVisible = buyEl && collapsedVisibleText(buyEl).includes('구매하기') ? 'in_stock' : null;
  const restockEl = findFirst(
    page.document,
    (el) =>
      hasClass(el, 'ReturnOrderPop') &&
      attr(el, 'data-pid') === page.route.productId &&
      collapsedVisibleText(el).includes('재입고 알림 신청'),
  );
  const stockOut: Stock | null = restockEl ? 'out' : null;
  const stock: readonly [Stock | null, ...(Stock | null)[]] =
    stockFromField === null && stockVisible === null && stockOut !== null
      ? [stockOut]
      : [stockFromField, stockVisible];
  const body = collapsedVisibleText(page.document);
  const regionEvidence = /서울특별시\s*금천구\s*벚꽃로\s*278/.exec(body)?.[0] ?? null;
  return {
    title,
    brand: title?.includes('ASUS') ? 'ASUS' : null,
    productId: [sku],
    mpn: [null],
    gtin: [gtin],
    price: [parseDisplayAmount(priceText, 'KRW'), parseStructuredAmount(totalText.replace(/,/g, ''), 'KRW')],
    currency: [priceText.includes('원') ? 'KRW' : null],
    stock,
    condition: ['new'],
    terms: 'regular',
    tax: 'unknown',
    regionEvidence,
  };
};
