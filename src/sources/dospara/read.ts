import { attr, collapsedVisibleText, findFirst, tagName } from '../us/html.js';
import { shownText } from '../intl/dom.js';
import { jsonLdProduct, type ReadProduct } from '../intl/product-page.js';
import { parseDisplayAmount, parseStructuredAmount } from '../intl/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const h1 = shownText(page, (el) => tagName(el) === 'h1');
  const priceEl = findFirst(page.document, (el) => attr(el, 'itemprop') === 'price');
  const priceContent = priceEl ? attr(priceEl, 'content') ?? null : null;
  const priceText = priceEl
    ? (() => {
        const parent = priceEl.parentNode;
        return parent ? collapsedVisibleText(parent) : collapsedVisibleText(priceEl);
      })()
    : '';
  const raw = page.inert.text;
  const stkname = /"stkname":"([^"]+)"/.exec(raw)?.[1] ?? null;
  const stockEmbedded = stkname === null ? null : /在庫なし|品切れ|販売終了/.test(stkname) ? 'out' : /お取り寄せ|入荷待ち|お問い合わせ/.test(stkname) ? 'preorder' : /出荷|在庫あり/.test(stkname) ? 'in_stock' : null;
  const body = collapsedVisibleText(page.document);
  const address = /東京都千代田区\s*[^ ]{0,30}/.exec(body)?.[0] ?? null;
  const hasMpn = (value: string | null): string | null =>
    value !== null && value.toUpperCase().includes(page.route.mpn.toUpperCase()) ? page.route.mpn : null;
  return {
    title: ld.title ?? h1,
    brand: ld.brand,
    productId: [ld.sku],
    mpn: [hasMpn(ld.title), hasMpn(h1)],
    price: [ld.price, parseStructuredAmount(priceContent, 'JPY'), parseDisplayAmount(priceText, 'JPY')],
    currency: [ld.currency],
    stock: [ld.stock, stockEmbedded],
    condition: [ld.condition],
    terms: 'regular',
    tax: raw.includes('税込') ? 'included' : 'unknown',
    regionEvidence: address,
  };
};
