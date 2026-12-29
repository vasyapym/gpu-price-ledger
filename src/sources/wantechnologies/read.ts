import { jsonLdProduct, shownText, type ReadProduct } from '../product-page.js';
import { attr, collapsedVisibleText, findAll, findFirst, hasClass, tagName } from '../us/html.js';
import { parseUsdDisplay } from '../us/money.js';

export const read: ReadProduct = (page) => {
  const ld = jsonLdProduct(page);
  const body = findFirst(page.document, (el) => tagName(el) === 'body');
  const bodyClass = body ? attr(body, 'class') ?? '' : '';
  const postId = /(?:^|\s)postid-(\d+)(?:\s|$)/.exec(bodyClass)?.[1] ?? null;
  const addToCart = findFirst(
    page.document,
    (el) => tagName(el) === 'button' && attr(el, 'name') === 'add-to-cart' && attr(el, 'value') !== undefined,
  );
  const addToCartId = addToCart ? attr(addToCart, 'value') ?? null : null;
  const specs = findFirst(page.document, (el) => hasClass(el, 'wan-specs'));
  const specValues = specs
    ? findAll(specs, (el) => hasClass(el, 'wan-specs__val')).map((el) => collapsedVisibleText(el))
    : [];
  const skuText = specValues.find((value) => value === page.route.mpn) ?? null;
  const conditionRaw = specValues.find((value) => /^(?:new|used|refurbished)$/i.test(value)) ?? null;
  const condition =
    conditionRaw === null
      ? null
      : conditionRaw.toLowerCase() === 'new'
        ? 'new'
        : conditionRaw.toLowerCase() === 'used'
          ? 'used'
          : conditionRaw.toLowerCase() === 'refurbished'
            ? 'refurbished'
            : null;
  const priceBlock = findFirst(page.document, (el) => tagName(el) === 'p' && hasClass(el, 'price'));
  const currentPriceEl = priceBlock
    ? findFirst(priceBlock, (el) => tagName(el) === 'ins') ?? priceBlock
    : null;
  const addressEl = findFirst(
    page.document,
    (el) => tagName(el) === 'span' && collapsedVisibleText(el).includes('Austin TX, USA 78731'),
  );
  const usEvidence = addressEl ? collapsedVisibleText(addressEl) : null;
  return {
    title: shownText(page, (el) => tagName(el) === 'h1') ?? ld.title,
    brand: ld.brand,
    productId: [postId, addToCartId],
    mpn: [ld.mpn, skuText],
    price: [ld.price, parseUsdDisplay(currentPriceEl ? collapsedVisibleText(currentPriceEl) : '')],
    currency: [ld.currency],
    stock: [ld.stock],
    condition: [ld.condition, condition],
    terms: 'regular',
    tax: 'unknown',
    usEvidence,
  };
};
