import { attr, collapsedVisibleText, findFirst, tagName, type DomNode } from '../us/html.js';
import { shownText } from '../intl/dom.js';
import { parseDisplayAmount, parseStructuredAmount } from '../intl/money.js';
import { collectJsonLdProducts, nonBlank, parseJsonLdScripts } from '../us/structured.js';
import type { ReadProduct } from '../intl/product-page.js';

function jsonLdName(page: Parameters<ReadProduct>[0]): string | null {
  const issues: Parameters<typeof parseJsonLdScripts>[1] = [];
  const roots = parseJsonLdScripts(page.inert, issues);
  const products = collectJsonLdProducts(roots);
  return products.length === 1 ? nonBlank(products[0]!['name']) : null;
}

export const read: ReadProduct = (page) => {
  const raw = page.inert.text;
  const title = jsonLdName(page) ?? shownText(page, (el) => tagName(el) === 'h1');
  const productCode = /"product_code":"([A-Za-z0-9 -]+)"/.exec(raw)?.[1] ?? null;
  const spec = /商品型番(?:<[^>]+>|\s)*([A-Za-z0-9 -]+)/.exec(raw)?.[1]?.trim() ?? null;
  const priceNumberEl = findFirst(page.document, (el) => attr(el, 'id') === 'price02');
  const visiblePrice = priceNumberEl ? parseDisplayAmount(`${collapsedVisibleText(priceNumberEl)}円`, 'JPY') : null;
  const embeddedPrice = parseStructuredAmount(/"price02":(\d+)/.exec(raw)?.[1] ?? null, 'JPY');
  const stockFind = /"stock_find":(true|false)/.exec(raw)?.[1] ?? null;
  const stockEmbedded = stockFind === 'true' ? 'in_stock' : stockFind === 'false' ? 'out' : null;
  const shipLabel = (() => {
    const dt = findFirst(page.document, (el) => tagName(el) === 'dt' && collapsedVisibleText(el) === '出荷予定');
    const parent = dt?.parentNode as { childNodes?: DomNode[] } | undefined;
    const siblings = parent?.childNodes ?? [];
    const start = siblings.indexOf(dt as never);
    for (let i = start + 1; i >= 0 && i < siblings.length; i += 1) {
      const node = siblings[i] as DomNode;
      if ((node as { tagName?: string }).tagName?.toLowerCase() === 'dd') return collapsedVisibleText(node);
    }
    return null;
  })();
  const stockVisible = shipLabel === null ? null : /在庫切れ|売り切れ|販売終了/.test(shipLabel) ? 'out' : /お取り寄せ|入荷待ち|お問い合わせ/.test(shipLabel) ? 'preorder' : /出荷/.test(shipLabel) ? 'in_stock' : null;
  const shopEl = findFirst(page.document, (el) => { const t = collapsedVisibleText(el); return t.includes('パソコン工房') && t.length < 120; });
  const shopEvidence = shopEl ? collapsedVisibleText(shopEl) : null;
  const hasMpn = (value: string | null): string | null =>
    value !== null && value.toUpperCase().includes(page.route.mpn.toUpperCase()) ? page.route.mpn : null;
  return {
    title,
    brand: null,
    productId: [page.route.productId],
    mpn: [hasMpn(productCode), hasMpn(spec)],
    price: [visiblePrice, embeddedPrice],
    currency: [visiblePrice ? 'JPY' : null],
    stock: [stockEmbedded, stockVisible],
    condition: ['new'],
    terms: 'regular',
    tax: raw.includes('税込') ? 'included' : 'unknown',
    regionEvidence: shopEvidence,
  };
};
