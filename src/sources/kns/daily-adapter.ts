import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type {
  Adapter,
  Candidate,
  Capture,
  Condition,
  DailyRequiredRequest,
  Issue,
  Page,
  SourceScope,
  Stock,
  Tax,
  Terms,
} from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import { REVIEWED_REQUEST, REVIEWED_SCOPE } from './request.js';
import {
  HtmlDocumentError,
  decodeUtf8Html,
  parseInertHtml,
  screenInertDenial,
} from '../html-document.js';

type PNode = DefaultTreeAdapterMap['node'];
type PElement = DefaultTreeAdapterMap['element'];

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const EXPECTED_TITLE =
  'Видеокарта ASUS nVidia GeForce RTX 5060 Ti 16Gb DUAL-RTX5060TI-O16G';
const EXPECTED_MODEL = 'GeForce RTX 5060 Ti Dual OC';
const EXPECTED_PN = '90YV0MH0-M0NA00';
const EXPECTED_BRAND = 'ASUS';
const EXPECTED_MPN = 'DUAL-RTX5060TI-O16G';
const EXPECTED_PRODUCT_ID = '758716';
const EXPECTED_LIST_ID = 'goods_card';
const MOSCOW_ADDRESS = 'Москва, ул. Шарикоподшипниковская, 38, стр. 1';
const MOSCOW_PHONE_DIGITS = '74956262020';
const BASKET_HANDLER =
  /^\s*RemoveCookie\s*\(\s*(['"])setPaymentID\1\s*\)\s*;\s*return\s+basket_addFunc\s*\(\s*17077\s*,\s*758716\s*\)\s*;?\s*$/;
const PRICE_VALIDITY_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

interface El {
  tag: string;
  attrs: Map<string, string>;
  children: Array<El | string>;
  parent: El | null;
}

function attrsOf(node: PElement): Map<string, string> {
  const map = new Map<string, string>();
  for (const attr of node.attrs ?? []) {
    map.set(attr.name.toLowerCase(), attr.value);
  }
  return map;
}

function convertNode(node: PNode, parent: El | null): Array<El | string> {
  const record = node as unknown as {
    tagName?: string;
    attrs?: Array<{ name: string; value: string }>;
    childNodes?: PNode[];
    value?: string;
    namespaceURI?: string;
    nodeName?: string;
  };
  if (record.tagName !== undefined) {
    const tag = record.tagName.toLowerCase();
    if (record.namespaceURI !== undefined && record.namespaceURI !== HTML_NAMESPACE) return [];
    if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') return [];
    const element: El = {
      tag,
      attrs: attrsOf(node as PElement),
      children: [],
      parent,
    };
    for (const child of record.childNodes ?? []) {
      element.children.push(...convertNode(child, element));
    }
    return [element];
  }
  if (record.nodeName === '#text' && typeof record.value === 'string') {
    return [record.value];
  }
  const out: Array<El | string> = [];
  for (const child of record.childNodes ?? []) {
    out.push(...convertNode(child, parent));
  }
  return out;
}

function buildTree(text: string): El {
  const document = parse(text, { scriptingEnabled: false });
  const root: El = { tag: '#document', attrs: new Map(), children: [], parent: null };
  root.children.push(...convertNode(document as unknown as PNode, root));
  return root;
}

function normText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u00a0\u202f\s]+/g, ' ')
    .trim();
}

function rawText(node: El | string): string {
  if (typeof node === 'string') return node;
  let out = '';
  for (const child of node.children) out += rawText(child);
  return out;
}

function textOf(node: El): string {
  return normText(rawText(node));
}

function attr(el: El, name: string): string | undefined {
  return el.attrs.get(name.toLowerCase());
}

function hasAttr(el: El, name: string): boolean {
  return el.attrs.has(name.toLowerCase());
}

function classTokens(el: El): string[] {
  return (attr(el, 'class') ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function hasClass(el: El, name: string): boolean {
  return classTokens(el).includes(name.toLowerCase());
}

function idTokens(el: El): string[] {
  const id = attr(el, 'id');
  return id ? [id.toLowerCase()] : [];
}

function propTokens(el: El): string[] {
  return (attr(el, 'itemprop') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

function hasProp(el: El, prop: string): boolean {
  return propTokens(el).includes(prop.toLowerCase());
}

function isScope(el: El): boolean {
  return hasAttr(el, 'itemscope');
}

function itemtypeTokens(el: El): string[] {
  return (attr(el, 'itemtype') ?? '')
    .split(/\s+/)
    .filter(Boolean);
}

function isSchemaType(el: El, name: string): boolean {
  return itemtypeTokens(el).some(
    (token) => token === `http://schema.org/${name}` || token === `https://schema.org/${name}`,
  );
}

function childElements(el: El): El[] {
  return el.children.filter((child): child is El => typeof child !== 'string');
}

function descendants(root: El, includeRoot = false): El[] {
  const out: El[] = [];
  const stack: El[] = includeRoot ? [root] : [...childElements(root)].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    out.push(current);
    const children = childElements(current);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return out;
}

function findAll(root: El, predicate: (el: El) => boolean, includeRoot = false): El[] {
  return descendants(root, includeRoot).filter(predicate);
}

function contains(ancestor: El, descendant: El): boolean {
  let current: El | null = descendant;
  while (current !== null) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
}

function closest(el: El, predicate: (el: El) => boolean, stop: El | null = null): El | null {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (predicate(current)) return current;
    current = current.parent;
  }
  return stop !== null && current === stop && predicate(stop) ? stop : null;
}

function lca(left: El, right: El): El | null {
  const seen = new Set<El>();
  let current: El | null = left;
  while (current !== null) {
    seen.add(current);
    current = current.parent;
  }
  current = right;
  while (current !== null) {
    if (seen.has(current)) return current;
    current = current.parent;
  }
  return null;
}

function nextElementSibling(el: El): El | null {
  const parent = el.parent;
  if (!parent) return null;
  const index = parent.children.indexOf(el);
  if (index < 0) return null;
  for (let cursor = index + 1; cursor < parent.children.length; cursor += 1) {
    const item = parent.children[cursor];
    if (item !== undefined && typeof item !== 'string') return item;
  }
  return null;
}

function isRecommendationContext(el: El): boolean {
  let current: El | null = el;
  while (current !== null) {
    const tokens = `${current.attrs.get('class') ?? ''} ${current.attrs.get('id') ?? ''}`.toLowerCase();
    if (/(recommend|related|review|similar|carousel|also|snippet|accessor)/.test(tokens)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function microValue(el: El): string {
  const content = attr(el, 'content');
  if (content !== undefined) return normText(content);
  const href = attr(el, 'href');
  if (href !== undefined && (el.tag === 'link' || el.tag === 'a' || el.tag === 'area')) {
    return href.trim();
  }
  const value = attr(el, 'value');
  if (value !== undefined && (el.tag === 'data' || el.tag === 'meter')) return normText(value);
  return textOf(el);
}

function ownedDescendants(root: El): El[] {
  const out: El[] = [];
  const walk = (parent: El): void => {
    for (const child of childElements(parent)) {
      if (isScope(child) && (isSchemaType(child, 'Product') || isSchemaType(child, 'Offer'))) {
        continue;
      }
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function isHiddenElement(el: El): boolean {
  if (el.tag === 'input' && attr(el, 'type')?.toLowerCase() === 'hidden') return true;
  if (hasAttr(el, 'hidden') || hasAttr(el, 'inert')) return true;
  if (attr(el, 'aria-hidden')?.toLowerCase() === 'true') return true;
  if (attr(el, 'aria-disabled')?.toLowerCase() === 'true') return true;
  if (attr(el, 'disabled') !== undefined) return true;
  const style = (attr(el, 'style') ?? '').toLowerCase();
  if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/.test(style)) return true;
  return false;
}

function isHiddenInBranch(button: El, stop: El): El | null {
  let current: El | null = button;
  while (current !== null) {
    if (isHiddenElement(current)) return current;
    if (current === stop) break;
    current = current.parent;
  }
  return null;
}

function readPhoneDigits(value: string): string[] {
  const matches = value.match(/\+?[\d(][\d\s()\-]{8,}\d/g) ?? [];
  return matches
    .map((part) => part.replace(/\D/g, ''))
    .filter((part) => part.length >= 10 && part.length <= 15);
}

function schemaAvailability(value: string): Stock | 'backorder' | null | 'unrecognized' {
  const trimmed = value.trim();
  const match = /^(https?:\/\/schema\.org\/)([A-Za-z]+)$/.exec(trimmed);
  if (!match) return trimmed.length === 0 ? null : 'unrecognized';
  const term = match[2];
  if (term === 'InStock') return 'in_stock';
  if (term === 'OutOfStock') return 'out';
  if (term === 'PreOrder' || term === 'PreSale') return 'preorder';
  if (term === 'BackOrder') return 'backorder';
  return 'unrecognized';
}

function knsDisplayedRubles(value: string): bigint | null {
  if (!/^(?:[1-9]\d*|[1-9]\d{0,2}(?: \d{3})+)$/.test(value)) return null;
  return BigInt(value.replace(/ /g, ''));
}

function knsOfferRubles(value: string): bigint | null {
  if (!/^[1-9]\d*(?:\.0+)?$/.test(value)) return null;
  return BigInt(value.split('.')[0]!);
}

function knsRoundedAnalytics(value: string): bigint | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) + (fraction.length > 0 && fraction[0]! >= '5' ? 1n : 0n);
}

function moscowCivilDate(capture: Capture): string {
  const instant = new Date(capture.verifiedAt || capture.fetchedAt);
  if (!Number.isFinite(instant.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const pick = (name: string) => parts.find((part) => part.type === name)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function sameRequired(left: DailyRequiredRequest, right: DailyRequiredRequest): boolean {
  return (
    left.key === right.key &&
    left.url === right.url &&
    left.origin === right.origin &&
    left.productId === right.productId &&
    left.mpn === right.mpn &&
    left.boardSlug === right.boardSlug &&
    left.configSlug === right.configSlug &&
    left.sellerKey === right.sellerKey &&
    left.requestContextId === right.requestContextId &&
    left.purpose === right.purpose
  );
}

function sameScope(left: SourceScope, right: SourceScope): boolean {
  return (
    left.sourceKey === right.sourceKey &&
    left.country === right.country &&
    left.region === right.region &&
    left.locale === right.locale &&
    left.channel === right.channel &&
    left.assortment === right.assortment &&
    left.boundaryVersion === right.boundaryVersion &&
    left.timezone === right.timezone
  );
}

interface ConditionEvidence {
  metaFound: boolean;
  metaCount: number;
  itemtypeOk: boolean;
  value: string;
  condition: Condition | null;
  nonnewNotice: boolean;
}

function isMarkdownLinkAnchor(el: El): boolean {
  if (el.tag !== 'a') return false;
  const href = (attr(el, 'href') ?? '').toLowerCase();
  const anchorText = textOf(el).toLowerCase();
  return /uchen|utsen|уцен/.test(href) || /^уцен[её]нные товары$/.test(anchorText);
}

function hasAncestorMarkdownAnchor(el: El, stop: El | null): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (isMarkdownLinkAnchor(current)) return true;
    current = current.parent;
  }
  return current === stop && stop !== null && isMarkdownLinkAnchor(stop);
}

function elementTokens(el: El): string {
  return `${attr(el, 'class') ?? ''} ${attr(el, 'id') ?? ''} ${attr(el, 'role') ?? ''} ${attr(el, 'data-role') ?? ''}`.toLowerCase();
}

function isConditionNoticeLike(el: El): boolean {
  return /(condition|notice|markdown|used|utsen|ucen|primechan|sale-state|product-state)/.test(elementTokens(el));
}

function isBoundNoticeContext(el: El, stop: El | null): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (isConditionNoticeLike(current)) return true;
    current = current.parent;
  }
  return stop !== null && isConditionNoticeLike(stop);
}

function isProseContext(el: El, stop: El | null): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (/(description|desc|about|faq|warranty|guarantee|delivery|return|review)/.test(elementTokens(current))) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function readConditionEvidence(
  offer: El,
  product: El,
  specSection: El | null,
): ConditionEvidence {
  const directMetas = childElements(offer).filter(
    (child) => child.tag === 'meta' && hasProp(child, 'itemCondition'),
  );
  const meta = directMetas.length === 1 ? directMetas[0]! : null;
  const itemtype = meta ? (attr(meta, 'itemtype') ?? '').trim() : '';
  const itemtypeOk = itemtype === 'http://schema.org/OfferItemCondition';
  const value = meta ? (attr(meta, 'content') ?? '').trim() : '';
  let condition: Condition | null = null;
  if (meta && itemtypeOk) {
    if (value === 'http://schema.org/NewCondition') condition = 'new';
    else if (value === 'http://schema.org/UsedCondition') condition = 'used';
    else if (value === 'http://schema.org/RefurbishedCondition') condition = 'refurbished';
  }
  let nonnewNotice = false;
  for (const el of descendants(product, true)) {
    if (isRecommendationContext(el)) continue;
    if (hasAncestorMarkdownAnchor(el, product)) continue;
    if (specSection !== null && (el === specSection || contains(specSection, el))) continue;
    if (el.tag !== 'p' && el.tag !== 'span' && el.tag !== 'div' && el.tag !== 'li' && el.tag !== 'strong' && el.tag !== 'b') {
      continue;
    }
    const noticeContext = isBoundNoticeContext(el, product);
    if (isProseContext(el, product) && !noticeContext) continue;
    const text = textOf(el).toLowerCase();
    if (!text || text.length > 300) continue;
    const unambiguousNonnew =
      /(?:витринн\w*\s+образец|витринный|внешний\s+вид\s*:\s*[^.;]{0,80}(?:б\s*\/\s*у|потертост|следы\s+установки)|(?:^|[^а-яёa-z])б\s*\/\s*у(?:[^а-яёa-z]|$)|следы\s+установки|потертост|(?<!не\s)восстановленн|refurbished|уцен[её]нн|уцен[её]нный)/i;
    const noticeOnlyNonnew = /(?:дефект|поврежден|неисправ|брак)/i;
    if (unambiguousNonnew.test(text) || (noticeContext && noticeOnlyNonnew.test(text))) {
      nonnewNotice = true;
    }
  }
  return {
    metaFound: directMetas.length > 0,
    metaCount: directMetas.length,
    itemtypeOk,
    value,
    condition,
    nonnewNotice,
  };
}

interface BasketEvidence {
  button: El | null;
  matchingButtons: El[];
  validOrdinary: boolean;
  analytics: string | null;
  analyticsPresent: boolean;
  problem: string | null;
}

function readBasketEvidence(product: El, required: DailyRequiredRequest): BasketEvidence {
  const buttons = findAll(
    product,
    (el) => el.tag === 'button' && hasClass(el, 'basket-add') && !isRecommendationContext(el),
  );
  const matching = buttons.filter(
    (button) =>
      attr(button, 'data-ga-event') === 'add_to_cart' &&
      attr(button, 'data-ga-id') === required.productId,
  );
  if (matching.length !== 1) {
    return {
      button: matching.length === 1 ? matching[0]! : null,
      matchingButtons: matching,
      validOrdinary: false,
      analytics: null,
      analyticsPresent: false,
      problem: matching.length === 0 ? 'ordinary basket control missing' : 'ambiguous ordinary basket controls',
    };
  }
  const button = matching[0]!;
  if (isHiddenInBranch(button, product) !== null) {
    return {
      button,
      matchingButtons: matching,
      validOrdinary: false,
      analytics: null,
      analyticsPresent: false,
      problem: 'ordinary basket control is disabled or hidden',
    };
  }
  if (textOf(button).toLowerCase() !== 'в корзину') {
    return {
      button,
      matchingButtons: matching,
      validOrdinary: false,
      analytics: null,
      analyticsPresent: false,
      problem: 'ordinary basket label changed',
    };
  }
  const listAttrs = [...button.attrs.entries()].filter(
    ([name]) => name === 'data-ga-list' || name === 'data-ga-list-id' || name === 'data-ga-listid',
  );
  for (const [, value] of listAttrs) {
    if (value.trim() !== EXPECTED_LIST_ID) {
      return {
        button,
        matchingButtons: matching,
        validOrdinary: false,
        analytics: null,
        analyticsPresent: false,
        problem: 'basket event list id differs from goods_card',
      };
    }
  }
  const handler = attr(button, 'onclick') ?? '';
  if (!BASKET_HANDLER.test(handler)) {
    return {
      button,
      matchingButtons: matching,
      validOrdinary: false,
      analytics: null,
      analyticsPresent: false,
      problem: 'ordinary basket handler differs from reviewed grammar',
    };
  }
  const analyticsRaw = attr(button, 'data-ga-value');
  return {
    button,
    matchingButtons: matching,
    validOrdinary: true,
    analytics: analyticsRaw === undefined ? null : analyticsRaw.trim(),
    analyticsPresent: analyticsRaw !== undefined,
    problem: null,
  };
}

interface FulfillmentEvidence {
  block: El | null;
  statusText: string | null;
  statusClasses: string[];
  pickupValue: string | null;
  deliveryValue: string | null;
}

function findLabelRow(block: El, label: string): { labelEl: El; row: El } | null {
  const needle = label.toLowerCase();
  const labelEl = descendants(block).find((el) => {
    if (isRecommendationContext(el)) return false;
    const text = textOf(el).toLowerCase();
    return text === needle;
  });
  if (!labelEl) return null;
  let row = labelEl.parent;
  while (row !== null && row !== block) {
    if (childElements(row).length > 1) return { labelEl, row };
    row = row.parent;
  }
  return null;
}

function valueInRow(row: El, labelEl: El, label: string): string | null {
  const full = textOf(row);
  const lower = full.toLowerCase();
  const needle = label.toLowerCase();
  const at = lower.indexOf(needle);
  if (at < 0) return null;
  const rest = normText(full.slice(at + label.length).replace(/^[\s:.-]+/, ''));
  if (rest.length > 0) return rest;
  const others = descendants(row).filter(
    (el) => !contains(labelEl, el) && el !== labelEl && !contains(el, labelEl) && textOf(el).length > 0,
  );
  const values = [...new Set(others.map((el) => textOf(el)).filter(Boolean))];
  return values.length === 1 ? values[0]! : null;
}

function readFulfillmentEvidence(product: El): FulfillmentEvidence {
  const blocks = findAll(
    product,
    (el) => el.tag === 'div' && hasClass(el, 'bg-body-tertiary') && !isRecommendationContext(el),
  );
  const candidates: FulfillmentEvidence[] = [];
  for (const block of blocks) {
    const statusRow = findLabelRow(block, 'Наличие:');
    if (!statusRow) continue;
    const statusSpan = descendants(statusRow.row).find((el) => el.tag === 'span' && hasClass(el, 'goods-status'));
    const pickup = findLabelRow(block, 'Самовывоз:');
    const delivery = findLabelRow(block, 'Доставка:');
    candidates.push({
      block,
      statusText: statusSpan ? textOf(statusSpan) : null,
      statusClasses: statusSpan ? classTokens(statusSpan) : [],
      pickupValue: pickup ? valueInRow(pickup.row, pickup.labelEl, 'Самовывоз:') : null,
      deliveryValue: delivery ? valueInRow(delivery.row, delivery.labelEl, 'Доставка:') : null,
    });
  }
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    return {
      block: null,
      statusText: null,
      statusClasses: [],
      pickupValue: null,
      deliveryValue: null,
    };
  }
  return {
    block: null,
    statusText: null,
    statusClasses: [],
    pickupValue: null,
    deliveryValue: null,
  };
}

function readMachineAvailability(offer: El): Stock | 'backorder' | null | 'unrecognized' {
  const values = [...new Set(ownedDescendants(offer).filter((el) => hasProp(el, 'availability')).map(microValue))];
  if (values.length === 0) return null;
  if (values.length > 1) return 'unrecognized';
  return schemaAvailability(values[0]!);
}

interface PriceEvidence {
  priceTitleCount: number;
  pairCount: number;
  visibleAmount: string | null;
  visibleUnit: string | null;
  offerPrice: string | null;
  offerPriceCount: number;
  currency: string | null;
  currencyCount: number;
  taxStatements: string[];
  priceValidUntil: string | null;
  priceValidUntilConflict: boolean;
  contradiction: string | null;
}

function inAlternativePriceBranch(el: El, stop: El): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    const tokens = `${current.attrs.get('class') ?? ''} ${current.attrs.get('id') ?? ''}`.toLowerCase();
    if (/(price-club|club|price-old|strike|legal|oferta|alternative)/.test(tokens)) return true;
    if (current.tag === 'a' && hasClass(current, 'price-club-block')) return true;
    current = current.parent;
  }
  return false;
}

function readPriceEvidence(offer: El): PriceEvidence {
  const titles = findAll(
    offer,
    (el) => el.tag === 'div' && hasClass(el, 'price-title') && textOf(el).toLowerCase() === 'цена:',
  );
  const pairs: Array<{ val: El; unit: El }> = [];
  for (const el of findAll(offer, (candidate) => candidate.tag === 'span' && hasClass(candidate, 'price-val'))) {
    if (inAlternativePriceBranch(el, offer)) continue;
    const next = nextElementSibling(el);
    if (next && next.tag === 'span' && hasClass(next, 'price-valute')) {
      pairs.push({ val: el, unit: next });
    }
  }
  let contradiction: string | null = null;
  const title = titles.length === 1 ? titles[0]! : null;
  const pair = pairs.length === 1 ? pairs[0]! : null;
  if (title && pair && lca(title, pair.val) === null) contradiction = 'price label and current pair have no shared price group';
  if (title && pair && lca(title, pair.val) === offer) contradiction = 'price label and current pair do not share an ordinary price group';

  const offerPriceEls = ownedDescendants(offer).filter((el) => hasProp(el, 'price'));
  const offerPrices = [...new Set(offerPriceEls.map(microValue))];
  const currencyEls = ownedDescendants(offer).filter((el) => hasProp(el, 'priceCurrency'));
  const currencies = [...new Set(currencyEls.map(microValue))];

  const taxStatements: string[] = [];
  if (pair) {
    const group = lca(title ?? pair.val, pair.val) ?? offer;
    for (const el of findAll(group, (candidate) => candidate.tag === 'span' && hasClass(candidate, 'price-org'))) {
      if (inAlternativePriceBranch(el, offer)) continue;
      const statement = textOf(el);
      if (statement) taxStatements.push(statement);
    }
  } else {
    for (const el of findAll(offer, (candidate) => candidate.tag === 'span' && hasClass(candidate, 'price-org'))) {
      if (inAlternativePriceBranch(el, offer)) continue;
      const statement = textOf(el);
      if (statement) taxStatements.push(statement);
    }
  }

  const priceValidUntilEls = ownedDescendants(offer).filter((el) => hasProp(el, 'priceValidUntil'));
  const priceValidUntilValues = [...new Set(priceValidUntilEls.map(microValue))];
  const priceValidUntilConflict = priceValidUntilValues.length > 1;
  const priceValidUntil = priceValidUntilValues.length === 1 ? priceValidUntilValues[0]! : null;

  return {
    priceTitleCount: titles.length,
    pairCount: pairs.length,
    visibleAmount: pair ? textOf(pair.val) : null,
    visibleUnit: pair ? textOf(pair.unit) : null,
    offerPrice: offerPrices.length === 1 ? offerPrices[0]! : null,
    offerPriceCount: offerPrices.length,
    currency: currencies.length === 1 ? currencies[0]! : null,
    currencyCount: currencies.length,
    taxStatements,
    priceValidUntil,
    priceValidUntilConflict,
    contradiction,
  };
}

function parseTax(
  statements: readonly string[],
): { tax: Tax; conflict: boolean } {
  let included = false;
  let excluded = false;
  for (const statement of statements) {
    const lower = statement.toLowerCase();
    const isIncluded =
      /(?:^|[^а-яё])включая\s+ндс/u.test(lower) ||
      /(?:^|[^а-яё])в\s+том\s+числе\s+ндс/u.test(lower) ||
      /(?:^|[^а-яё])с\s+уч[её]том\s+ндс/u.test(lower) ||
      /(?:^|[^а-яё])цена\s+включает\s+ндс/u.test(lower) ||
      /(?:^|[^а-яё])ндс\s+включ[её]н/u.test(lower);
    const isExcluded =
      (/(?:^|[^а-яё])(?:цена\s+)?без\s+ндс/u.test(lower) &&
        /(дополнительно|сверх|не\s+включ|оплачивается|начисляется|плюс\s+ндс)/.test(lower)) ||
      /(?:^|[^а-яё])ндс\s+не\s+включ[её]н/u.test(lower) ||
      /\+\s*ндс/u.test(lower) ||
      /(?:^|[^а-яё])сверх\s+ндс/u.test(lower);
    if (isIncluded) included = true;
    if (isExcluded) excluded = true;
  }
  if (included && excluded) return { tax: 'unknown', conflict: true };
  if (included) return { tax: 'included', conflict: false };
  if (excluded) return { tax: 'excluded', conflict: false };
  return { tax: 'unknown', conflict: false };
}

interface RegionEvidence {
  regionEvidence: string;
  regionStatus: 'verified' | 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH';
}

function ancestorHasTag(el: El, tag: string): boolean {
  let current = el.parent;
  while (current !== null) {
    if (current.tag === tag) return true;
    current = current.parent;
  }
  return false;
}

function isCompatibleRegionValue(value: string): boolean {
  const normalized = normText(value).toLowerCase().replace(/ё/g, 'е');
  if (normalized.length === 0) return true;
  if (normalized.includes('москв')) return true;
  return /^(?:ru|russia|росси[а-яё]*|рф)$/.test(normalized);
}

function containsContraryDeliveryText(value: string): boolean {
  const text = normText(value).toLowerCase().replace(/ё/g, 'е');
  if (!text || text.includes('москв')) return false;
  const destination = /(?:доставка|самовывоз|отправка)\s*:?\s*только\s+(?:по|в|во)\s+([а-яa-z][а-яa-z\s-]{0,50}?)(?=$|[.,;:)])/iu.exec(
    text,
  );
  if (destination?.[1] && !isCompatibleRegionValue(destination[1])) return true;
  const selected = /(?:ваш\s+город|выбранный\s+город|город\s+доставки)\s*:?\s*([а-яa-z][а-яa-z-]{1,30})/iu.exec(
    text,
  );
  return selected?.[1] !== undefined && !isCompatibleRegionValue(selected[1]);
}

function readRegionEvidence(
  root: El,
  product: El,
  offer: El,
  fulfillment: FulfillmentEvidence,
): RegionEvidence {
  // 1. Local contact witness: address + phone co-occurring in one page-header contact unit outside product.
  let localContactOk = false;
  const contactCandidates = descendants(root).filter((el) => {
    if (contains(product, el) || contains(el, product) || isRecommendationContext(el)) return false;
    if (el.tag === 'footer' || ancestorHasTag(el, 'footer')) return false;
    const tokens = elementTokens(el);
    const headerLike =
      el.tag === 'header' ||
      ancestorHasTag(el, 'header') ||
      /(header|topbar|top-bar|site-head|head-contacts)/.test(tokens);
    if (!headerLike) return false;
    const text = textOf(el);
    if (!text.toLowerCase().includes(MOSCOW_ADDRESS.toLowerCase())) return false;
    return readPhoneDigits(text).includes(MOSCOW_PHONE_DIGITS);
  });
  localContactOk = contactCandidates.length > 0;

  // 2/3. Offer-scoped shipping destination and return applicability.
  let explicitMismatch = false;
  const shippingScopes = ownedDescendants(offer).filter(
    (el) => hasProp(el, 'shippingDetails') || isSchemaType(el, 'OfferShippingDetails'),
  );
  let shippingOk = false;
  if (shippingScopes.length > 0) {
    for (const scopeEl of shippingScopes) {
      const destinations = ownedDescendants(scopeEl).filter((el) => hasProp(el, 'shippingDestination'));
      for (const destination of destinations) {
        const countries = ownedDescendants(destination)
          .filter((el) => hasProp(el, 'addressCountry'))
          .map(microValue);
        for (const country of countries) {
          if (country === 'RU') shippingOk = true;
          else if (country.length > 0) explicitMismatch = true;
        }
      }
    }
  }
  const returnScopes = ownedDescendants(offer).filter(
    (el) =>
      hasProp(el, 'hasMerchantReturnPolicy') ||
      hasProp(el, 'merchantReturnPolicy') ||
      isSchemaType(el, 'MerchantReturnPolicy'),
  );
  let returnOk = false;
  if (returnScopes.length > 0) {
    for (const scopeEl of returnScopes) {
      const countries = ownedDescendants(scopeEl)
        .filter((el) => hasProp(el, 'applicableCountry'))
        .map(microValue);
      for (const country of countries) {
        if (country === 'RU') returnOk = true;
        else if (country.length > 0) explicitMismatch = true;
      }
    }
  }

  // 4. Product-bound local fulfillment rows.
  const fulfillmentOk =
    fulfillment.pickupValue !== null &&
    fulfillment.pickupValue.length > 0 &&
    fulfillment.deliveryValue !== null &&
    fulfillment.deliveryValue.length > 0;

  if (
    containsContraryDeliveryText(`Доставка: ${fulfillment.deliveryValue ?? ''}`) ||
    containsContraryDeliveryText(`Самовывоз: ${fulfillment.pickupValue ?? ''}`)
  ) {
    explicitMismatch = true;
  }

  // Explicit contrary selected city / region markers outside the product dominate missing evidence.
  for (const el of descendants(root)) {
    if (contains(product, el) || isRecommendationContext(el)) continue;
    const markerAttrs = ['data-city', 'data-selected-city', 'data-region', 'data-selected-region', 'data-delivery-city', 'data-delivery-region'];
    for (const name of markerAttrs) {
      const value = attr(el, name);
      if (value !== undefined && !isCompatibleRegionValue(value)) explicitMismatch = true;
    }
    const tokens = elementTokens(el);
    if (/(selected-city|current-city|city-current|user-city|city-selector|selected-region|current-region|region-current|user-region)/.test(tokens)) {
      const value = textOf(el);
      if (value.length > 0 && !isCompatibleRegionValue(value)) explicitMismatch = true;
    }
    if (el.tag === 'select') {
      const name = `${attr(el, 'name') ?? ''} ${attr(el, 'id') ?? ''}`.toLowerCase();
      if (/city|region|город|регион/.test(name)) {
        const selected = findAll(el, (option) => option.tag === 'option' && hasAttr(option, 'selected'));
        for (const option of selected) {
          const value = textOf(option);
          if (value.length > 0 && !isCompatibleRegionValue(value)) explicitMismatch = true;
        }
      }
    }
    const text = textOf(el);
    if (text.length > 0 && text.length <= 300 && containsContraryDeliveryText(text)) {
      explicitMismatch = true;
    }
  }

  if (explicitMismatch) {
    return { regionEvidence: '', regionStatus: 'REGION_MISMATCH' };
  }
  if (!localContactOk || !shippingOk || !returnOk || !fulfillmentOk) {
    return { regionEvidence: '', regionStatus: 'REGION_EVIDENCE_UNVERIFIED' };
  }
  return { regionEvidence: 'Москва', regionStatus: 'verified' };
}

interface SpecEvidence {
  labels: Map<string, string>;
  values: string[];
  conflictLabels: Set<string>;
}

function findSpecSection(root: El): El | null {
  const headings = findAll(
    root,
    (el) =>
      !isRecommendationContext(el) &&
      el.tag !== 'html' &&
      el.tag !== 'body' &&
      textOf(el).toLowerCase() === 'основные характеристики',
  ).filter((el) => !descendants(el).some((child) => textOf(child).toLowerCase() === 'основные характеристики'));
  const sections: El[] = [];
  for (const heading of headings) {
    let current = heading.parent;
    while (current !== null && current.tag !== '#document') {
      if (descendants(current).some((el) => hasClass(el, 'field-ex-name'))) {
        if (!sections.includes(current)) sections.push(current);
        break;
      }
      current = current.parent;
    }
  }
  return sections.length === 1 ? sections[0]! : null;
}

function readSpecEvidence(section: El): SpecEvidence {
  const labels = new Map<string, string>();
  const conflictLabels = new Set<string>();
  const labelEls = findAll(section, (el) => hasClass(el, 'field-ex-name') && !isRecommendationContext(el));
  const values: string[] = [];
  for (const labelEl of labelEls) {
    const label = textOf(labelEl).toLowerCase();
    if (!label) continue;
    let row = labelEl.parent;
    let found: string | null = null;
    while (row !== null && row !== section.parent) {
      if (row !== section) {
        const divs = descendants(row).filter(
          (el) =>
            el.tag === 'div' &&
            el !== labelEl &&
            !contains(labelEl, el) &&
            !contains(el, labelEl) &&
            !hasClass(el, 'field-ex-name') &&
            !descendants(el, true).some((child) => hasClass(child, 'field-ex-name')) &&
            textOf(el).length > 0,
        );
        const minimal = divs.filter((candidate) => !divs.some((other) => other !== candidate && contains(candidate, other)));
        const texts = [...new Set(minimal.map((el) => textOf(el)).filter(Boolean))];
        if (texts.length === 1) {
          found = texts[0]!;
          break;
        }
        if (texts.length > 1) {
          conflictLabels.add(label);
          break;
        }
      }
      row = row.parent;
      if (row === section) {
        // Continue into the section itself as the row container if needed.
        continue;
      }
    }
    if (found === null) {
      // Fallback: sibling value div within the nearest ancestor that has only this field label.
      let current = labelEl.parent;
      while (current !== null && current !== section.parent) {
        const labelCount = descendants(current).filter((el) => hasClass(el, 'field-ex-name')).length;
        if (labelCount === 1) {
          const siblings = childElements(current)
            .filter((el) => el !== labelEl && !contains(labelEl, el) && !contains(el, labelEl))
            .filter((el) => textOf(el).length > 0);
          const texts = [...new Set(siblings.map((el) => textOf(el)).filter(Boolean))];
          if (texts.length === 1) {
            found = texts[0]!;
            break;
          }
        }
        current = current.parent;
      }
    }
    if (found !== null) {
      if (labels.has(label) && labels.get(label) !== found) conflictLabels.add(label);
      labels.set(label, found);
      values.push(found);
    }
  }
  return { labels, values, conflictLabels };
}

function isSkippedRestrictionAnchor(el: El): boolean {
  if (el.tag !== 'a') return false;
  if (isMarkdownLinkAnchor(el)) return true;
  if (/(создать\s+оферту|еаист)/i.test(textOf(el))) return true;
  return hasClass(el, 'price-club-block');
}

function hasSkippedRestrictionAnchor(el: El, stop: El | null): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (isSkippedRestrictionAnchor(current)) return true;
    current = current.parent;
  }
  return false;
}

function isPurchaseBranchContext(el: El, stop: El): boolean {
  let current: El | null = el;
  while (current !== null && current !== stop) {
    if (/(basket|buy|purchase|action|cart|order|restriction|notice|note|terms|club|legal|price|offer)/.test(elementTokens(current))) {
      return true;
    }
    current = current.parent;
  }
  return /(price|offer)/.test(elementTokens(stop));
}

function readRestriction(
  product: El,
  offer: El,
): { terms: Terms; reason: string | null } | null {
  const parts: string[] = [];
  const collectText = (node: El): void => {
    for (const el of descendants(node, true)) {
      if (isRecommendationContext(el)) continue;
      if (hasSkippedRestrictionAnchor(el, node)) continue;
      if (isProseContext(el, node)) continue;
      if (!isPurchaseBranchContext(el, node)) continue;
      const value = textOf(el);
      if (value && value.length <= 300) parts.push(value);
    }
  };
  collectText(product);
  collectText(offer);
  const text = parts.join(' \n ').toLowerCase();

  const patterns: Array<{ terms: Terms; reason: string | null; regex: RegExp }> = [
    {
      terms: 'member',
      reason: null,
      regex:
        /(только\s+(?:для\s+)?(?:участников|членов|членам|участникам)\s+клуба|только\s+для\s+клубных\s+карт|только\s+по\s+клубной\s+цене|доступно\s+только\s+(?:участникам|членам|членам\s+клуба)|исключительно\s+для\s+(?:участников|членов)\s+клуба)/i,
    },
    {
      terms: 'coupon',
      reason: null,
      regex: /(только\s+по\s+промокоду|только\s+с\s+промокодом|только\s+по\s+купону|только\s+с\s+купоном|исключительно\s+по\s+промокоду)/i,
    },
    {
      terms: 'credit',
      reason: null,
      regex: /(только\s+в\s+кредит|только\s+по\s+кредиту|исключительно\s+в\s+кредит|доступно\s+только\s+в\s+кредит)/i,
    },
    {
      terms: 'unknown',
      reason: 'quote_only',
      regex: /(только\s+по\s+запросу|цена\s+по\s+запросу|стоимость\s+по\s+запросу|по\s+предварительному\s+запросу)/i,
    },
    {
      terms: 'unknown',
      reason: 'business_only',
      regex:
        /(только\s+для\s+юридических\s+лиц|только\s+для\s+юрлиц|только\s+для\s+бизнеса|только\s+для\s+корпоративных\s+клиентов|исключительно\s+для\s+юридических\s+лиц)/i,
    },
    {
      terms: 'unknown',
      reason: 'account_only',
      regex:
        /(только\s+для\s+зарегистрированных|только\s+для\s+авторизованных|требуется\s+(?:вход|авторизация|регистрация)|обязательная\s+(?:авторизация|регистрация)|только\s+после\s+входа)/i,
    },
    {
      terms: 'unknown',
      reason: 'pack_only',
      regex:
        /(только\s+комплектом|только\s+набором|прода[её]тся\s+только\s+комплектом|прода[её]тся\s+только\s+набором|только\s+в\s+составе\s+комплекта|только\s+упаковкой|кратно\s+упаковке)/i,
    },
  ];
  for (const pattern of patterns) {
    if (pattern.regex.test(text)) {
      return { terms: pattern.terms, reason: pattern.reason };
    }
  }
  const minPatterns = [
    /минимальн[а-яё]*\s+(?:заказ|количество|покупка|партия)[^\d]{0,20}(\d+)/i,
    /не\s+менее\s+(\d+)\s*(?:шт|штук)/i,
    /(?:^|\s)от\s+(\d+)\s*(?:шт|штук)/i,
    /минимум\s+(\d+)\s*(?:шт|штук)/i,
    /количество\s+от\s+(\d+)/i,
    /только\s+от\s+(\d+)\s*(?:шт|штук)/i,
    /(\d+)\s*(?:шт|штук)\.?\s*минимум/i,
    /партия\s+от\s+(\d+)/i,
  ];
  for (const regex of minPatterns) {
    const match = regex.exec(text);
    if (match?.[1] && Number(match[1]) > 1) {
      return { terms: 'unknown', reason: 'minimum_quantity' };
    }
  }
  for (const el of findAll(product, (candidate) => candidate.tag === 'input' && !isRecommendationContext(candidate))) {
    if (isProseContext(el, product)) continue;
    const name = `${attr(el, 'name') ?? ''} ${attr(el, 'id') ?? ''}`.toLowerCase();
    if (/quantity|qty|кол/.test(name)) {
      const min = Number(attr(el, 'min') ?? '');
      if (Number.isFinite(min) && min > 1) return { terms: 'unknown', reason: 'minimum_quantity' };
    }
  }
  return null;
}

function priceIncluded(
  evidence: PriceEvidence,
  basket: BasketEvidence,
  capture: Capture,
): { price: string | null; currency: string | null; tax: Tax; failure: string | null } {
  const p = evidence;
  if (p.contradiction) return { price: null, currency: null, tax: 'unknown', failure: p.contradiction };
  if (p.priceValidUntilConflict) {
    return { price: null, currency: null, tax: 'unknown', failure: 'conflicting or ambiguous priceValidUntil declarations' };
  }
  const amountPresent =
    p.pairCount > 0 ||
    p.offerPriceCount > 0 ||
    p.visibleAmount !== null ||
    p.offerPrice !== null;
  if (amountPresent) {
    if (p.priceTitleCount !== 1 || p.pairCount !== 1 || p.offerPriceCount !== 1) {
      return { price: null, currency: null, tax: 'unknown', failure: 'ordinary price lane is incomplete or ambiguous' };
    }
    const visibleUnitLower = (p.visibleUnit ?? '').toLowerCase();
    if (p.visibleAmount === null || (visibleUnitLower !== 'руб.' && p.visibleUnit !== '₽')) {
      return { price: null, currency: null, tax: 'unknown', failure: 'ordinary visible amount/unit missing or invalid' };
    }
    if (p.offerPrice === null || p.currency !== 'RUB' || p.currencyCount !== 1) {
      return { price: null, currency: null, tax: 'unknown', failure: 'ordinary structured price/currency invalid' };
    }
    const advertised = knsDisplayedRubles(p.visibleAmount);
    const structured = knsOfferRubles(p.offerPrice);
    if (advertised === null || structured === null || advertised !== structured) {
      return { price: null, currency: null, tax: 'unknown', failure: 'ordinary displayed and structured prices disagree' };
    }
    if (basket.analyticsPresent) {
      const raw = basket.analytics ?? '';
      const rounded = raw.length === 0 ? null : knsRoundedAnalytics(raw);
      if (rounded === null || rounded !== advertised) {
        return { price: null, currency: null, tax: 'unknown', failure: 'basket analytics do not agree with advertised price' };
      }
    }
    if (p.priceValidUntil !== null) {
      const match = PRICE_VALIDITY_DATE.exec(p.priceValidUntil.trim());
      const civil = moscowCivilDate(capture);
      if (!match || !civil) {
        return { price: null, currency: null, tax: 'unknown', failure: 'authoritative price validity date invalid' };
      }
      if (p.priceValidUntil.trim() < civil) {
        return { price: null, currency: null, tax: 'unknown', failure: 'advertised price validity date is before capture date' };
      }
    }
    const taxParsed = parseTax(p.taxStatements);
    if (taxParsed.conflict) {
      return { price: null, currency: null, tax: 'unknown', failure: 'conflicting ordinary-price tax statements' };
    }
    return { price: advertised.toString(), currency: 'RUB', tax: taxParsed.tax, failure: null };
  }
  // Recognized negative/ineligible branch with no ordinary amount.
  if (p.currencyCount > 1 || (p.currency !== null && p.currency !== 'RUB')) {
    return { price: null, currency: null, tax: 'unknown', failure: 'explicit currency contradicts RUB' };
  }
  if (p.priceTitleCount > 1 || p.pairCount > 1 || p.offerPriceCount > 1) {
    return { price: null, currency: null, tax: 'unknown', failure: 'ambiguous ordinary price elements' };
  }
  const taxParsed = parseTax(p.taxStatements);
  if (taxParsed.conflict) {
    return { price: null, currency: 'RUB', tax: 'unknown', failure: 'conflicting ordinary-price tax statements' };
  }
  return { price: null, currency: p.currency === 'RUB' ? 'RUB' : null, tax: taxParsed.tax, failure: null };
}

export class StrictKnsDailyAdapter implements Adapter {
  readonly key = 'kns';
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    if (!sameScope(scope, REVIEWED_SCOPE)) {
      return this.fail('BOUNDARY_MISMATCH', 'scope differs from the frozen KNS reviewed scope', 'scope');
    }
    return this.interpret(scope, capture, REVIEWED_REQUEST);
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    if (!sameRequired(required, REVIEWED_REQUEST)) {
      return this.fail('BOUNDARY_MISMATCH', 'required request differs from the frozen KNS reviewed request', 'required');
    }
    if (!sameScope(scope, REVIEWED_SCOPE)) {
      return this.fail('BOUNDARY_MISMATCH', 'scope differs from the frozen KNS reviewed scope', 'scope');
    }
    return this.interpret(scope, capture, required);
  }

  private fail(code: string, detail: string, locator = 'document'): Page {
    const issue: Issue = { code, severity: 'scope', locator, detail };
    return { rows: [], next: [], terminal: true, issues: [issue] };
  }

  private interpret(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    if (capture.status !== 200) {
      return this.fail('HTTP_STATUS', `capture status ${capture.status} is not 200`, 'status');
    }
    if (
      capture.requestKey !== required.key ||
      capture.url !== required.url ||
      capture.finalUrl !== required.url
    ) {
      return this.fail('PRODUCT_MISMATCH', 'capture request identity does not match reviewed request', 'request');
    }
    let inertDoc;
    try {
      inertDoc = parseInertHtml(capture.bytes);
    } catch (error) {
      const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
      return this.fail(code, 'HTML document could not be decoded inertly');
    }
    const denial = screenInertDenial(inertDoc);
    if (denial) return this.fail(denial, 'page class is a challenge or denial/interstitial');

    let text: string;
    try {
      text = decodeUtf8Html(capture.bytes);
    } catch (error) {
      const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
      return this.fail(code, 'HTML document could not be decoded inertly');
    }
    let root: El;
    try {
      root = buildTree(text);
    } catch {
      return this.fail('INVALID_BODY', 'inert HTML tree could not be parsed');
    }

    // Canonical and optional og:url must agree exactly with the reviewed URL.
    if (inertDoc.canonicalLinks.length !== 1 || inertDoc.canonicalLinks[0] !== required.url) {
      return this.fail('PRODUCT_MISMATCH', 'canonical link is missing, duplicated or differs from reviewed URL', 'canonical');
    }
    const ogUrls = findAll(
      root,
      (el) => el.tag === 'meta' && (attr(el, 'property') ?? '').toLowerCase() === 'og:url',
    );
    if (ogUrls.length > 1) {
      return this.fail('PRODUCT_MISMATCH', 'multiple og:url declarations', 'og:url');
    }
    if (ogUrls.length === 1 && (attr(ogUrls[0]!, 'content') ?? '').trim() !== required.url) {
      return this.fail('PRODUCT_MISMATCH', 'og:url disagrees with reviewed URL', 'og:url');
    }

    // Primary heading and exact terminal MPN.
    const headings = findAll(
      root,
      (el) => el.tag === 'h1' && hasProp(el, 'name') && !isRecommendationContext(el),
    );
    if (headings.length === 0) {
      return this.fail('STRUCTURE_UNRECOGNIZED', 'primary h1[itemprop=name] missing', 'h1');
    }
    if (headings.length > 1) {
      return this.fail('AMBIGUOUS_PRODUCT', 'multiple primary product headings', 'h1');
    }
    const headingText = textOf(headings[0]!);
    if (headingText.toLowerCase() !== EXPECTED_TITLE.toLowerCase()) {
      return this.fail('PRODUCT_MISMATCH', 'primary heading differs from reviewed product title', 'h1');
    }
    const terminalToken = headingText.split(' ').at(-1) ?? '';
    if (normalizeMpn(terminalToken) !== normalizeMpn(required.mpn) || normalizeMpn(required.mpn) !== EXPECTED_MPN) {
      return this.fail('PRODUCT_MISMATCH', 'primary heading MPN differs from reviewed request', 'h1');
    }

    // Primary product block P and primary Offer O.
    const productBlocks = findAll(
      root,
      (el) => el.tag === 'div' && hasClass(el, 'goods-info') && !isRecommendationContext(el),
    );
    if (productBlocks.length === 0) {
      return this.fail('STRUCTURE_UNRECOGNIZED', 'primary div.goods-info block missing', 'goods-info');
    }
    if (productBlocks.length > 1) {
      return this.fail('AMBIGUOUS_PRODUCT', 'multiple div.goods-info blocks', 'goods-info');
    }
    const product = productBlocks[0]!;
    const offers = findAll(
      root,
      (el) =>
        el.tag === 'div' &&
        hasClass(el, 'goods-column-price') &&
        hasProp(el, 'offers') &&
        isScope(el) &&
        (attr(el, 'itemtype') ?? '').trim() === 'http://schema.org/Offer' &&
        !isRecommendationContext(el),
    );
    if (offers.length === 0) {
      return this.fail('STRUCTURE_UNRECOGNIZED', 'primary selling Offer is missing', 'offers');
    }
    if (offers.length > 1) {
      return this.fail('AMBIGUOUS_OFFER', 'multiple competing primary Offers', 'offers');
    }
    const offer = offers[0]!;
    if (!contains(product, offer)) {
      return this.fail('STRUCTURE_UNRECOGNIZED', 'primary Offer is not inside the primary product block', 'offers');
    }

    // SKU, brand and structured MPN, scoped to P/O.
    const skuValues = [
      ...new Set(
        descendants(product)
          .filter((el) => hasProp(el, 'sku') && !isRecommendationContext(el))
          .map(microValue),
      ),
    ];
    if (skuValues.length !== 1 || skuValues[0] !== required.productId || required.productId !== EXPECTED_PRODUCT_ID) {
      return this.fail('PRODUCT_MISMATCH', 'associated SKU differs from reviewed product', 'sku');
    }
    const brandEls = descendants(product).filter((el) => hasProp(el, 'brand') && !isRecommendationContext(el));
    const brandValues = brandEls.map((el) => {
      const scopedName = descendants(el).find((child) => hasProp(child, 'name'));
      return normText(scopedName ? microValue(scopedName) : microValue(el));
    });
    const uniqueBrands = [...new Set(brandValues.map((value) => value.toLowerCase()))];
    if (uniqueBrands.length !== 1 || uniqueBrands[0] !== 'asus') {
      return this.fail('PRODUCT_MISMATCH', 'associated brand is missing or differs from ASUS', 'brand');
    }
    const structuredMpns = descendants(product)
      .filter((el) => hasProp(el, 'mpn') && !isRecommendationContext(el))
      .map(microValue);
    for (const mpn of structuredMpns) {
      if (normalizeMpn(mpn) !== normalizeMpn(required.mpn)) {
        return this.fail('PRODUCT_MISMATCH', 'structured MPN conflicts with reviewed request', 'mpn');
      }
    }

    // Product specification section.
    const specSection = findSpecSection(root);
    if (!specSection) {
      return this.fail('STRUCTURE_UNRECOGNIZED', 'product specification section Основные характеристики missing or ambiguous', 'specs');
    }
    const specs = readSpecEvidence(specSection);
    if (specs.conflictLabels.size > 0) {
      return this.fail('PRODUCT_MISMATCH', 'conflicting duplicate specification values', 'specs');
    }
    const specValue = (label: string): string | undefined => specs.labels.get(label.toLowerCase());
    const model = specValue('Модель');
    if (!model || model.toLowerCase() !== EXPECTED_MODEL.toLowerCase()) {
      return this.fail('PRODUCT_MISMATCH', 'specification model differs from reviewed configuration', 'specs:model');
    }
    const pn = specValue('PN');
    if (pn !== EXPECTED_PN) {
      return this.fail('PRODUCT_MISMATCH', 'specification PN differs from confirmed manufacturer PN', 'specs:pn');
    }
    const gpuVendor = specValue('Производитель видеопроцессора');
    if (!gpuVendor || gpuVendor.toLowerCase() !== 'nvidia') {
      return this.fail('PRODUCT_MISMATCH', 'GPU vendor differs from NVIDIA', 'specs:gpuVendor');
    }
    const gpu = specValue('Графический процессор');
    if (!gpu || !/\bnvidia\s+geforce\s+rtx\s+5060\s+ti\b/i.test(gpu)) {
      return this.fail('PRODUCT_MISMATCH', 'GPU model differs from NVIDIA GeForce RTX 5060 Ti', 'specs:gpu');
    }
    let memoryEntries = [...specs.labels.entries()].filter(([label]) => /памят/i.test(label));
    if (memoryEntries.length === 0) {
      memoryEntries = [...specs.labels.entries()].filter(([label, value]) => /памят/i.test(`${label} ${value}`));
    }
    const memoryValues = memoryEntries.map(([, value]) => value);
    let sawGddr7 = false;
    let sawCapacity = false;
    for (const value of memoryValues) {
      if (/\bgddr7\b/i.test(value)) sawGddr7 = true;
      for (const match of value.matchAll(
        /(\d{1,4})\s*(гб|gb)(?!\s*(?:\/|с(?:ек)?(?![а-яё])|гц|в\s+секунд)|[a-zа-яё])/giu,
      )) {
        sawCapacity = true;
        if (BigInt(match[1]!) * 1024n !== 16384n) {
          return this.fail('PRODUCT_MISMATCH', 'incompatible primary memory capacity', 'specs:memory');
        }
      }
      for (const match of value.matchAll(
        /(\d{1,5})\s*(мб|mb)(?!\s*(?:\/|с(?:ек)?(?![а-яё])|гц|в\s+секунд)|[a-zа-яё])/giu,
      )) {
        sawCapacity = true;
        if (BigInt(match[1]!) !== 16384n) {
          return this.fail('PRODUCT_MISMATCH', 'incompatible primary memory capacity', 'specs:memory');
        }
      }
    }
    if (memoryEntries.length === 0 || !sawGddr7 || !sawCapacity) {
      return this.fail('PRODUCT_MISMATCH', 'primary memory specification lacks compatible 16 GB GDDR7 facts', 'specs:memory');
    }
    for (const [label, value] of specs.labels.entries()) {
      const interfaceMatch = /pci\s*express\s*(\d+(?:\.\d+)?)/i.exec(value);
      if (interfaceMatch && interfaceMatch[1] !== '5.0' && interfaceMatch[1] !== '5') {
        return this.fail('PRODUCT_MISMATCH', 'incompatible primary interface specification', 'specs:interface');
      }
      if (/(шина|разрядность)/i.test(label)) {
        const busMatch = /(\d+)\s*бит/i.exec(value);
        if (busMatch && busMatch[1] !== '128') {
          return this.fail('PRODUCT_MISMATCH', 'incompatible primary bus-width specification', 'specs:bus');
        }
      }
      if (/ревизи/i.test(label) && value.trim().length > 0) {
        return this.fail('PRODUCT_MISMATCH', 'incompatible explicit product revision', 'specs:revision');
      }
    }

    // Condition, stock, basket, price and region.
    const conditionEvidence = readConditionEvidence(offer, product, specSection);
    if (conditionEvidence.metaCount > 1) {
      return this.fail('CONDITION_CONFLICT', 'multiple condition declarations on the primary Offer', 'condition');
    }
    const basket = readBasketEvidence(product, required);
    const fulfillment = readFulfillmentEvidence(product);
    const machineStock = readMachineAvailability(offer);
    const priceEvidence = readPriceEvidence(offer);
    const restriction = readRestriction(product, offer);
    const region = readRegionEvidence(root, product, offer, fulfillment);

    // Visible stock state.
    let visibleStock: Stock | 'backorder' | 'unrecognized' | null = null;
    if (fulfillment.statusText !== null) {
      const status = fulfillment.statusText.toLowerCase();
      if (status === 'в наличии на складе') {
        if (fulfillment.statusClasses.includes('status-30')) visibleStock = 'in_stock';
        else visibleStock = 'unrecognized';
      } else if (status === 'нет в наличии' || status === 'нет на складе' || status === 'отсутствует в наличии') {
        visibleStock = 'out';
      } else if (status === 'предзаказ' || status === 'предварительный заказ') {
        visibleStock = 'preorder';
      } else if (
        status === 'под заказ' ||
        status === 'ожидается поступление' ||
        status === 'поставка ожидается'
      ) {
        visibleStock = 'backorder';
      } else {
        visibleStock = 'unrecognized';
      }
    }

    const stockConflict =
      (visibleStock === 'in_stock' && machineStock !== 'in_stock') ||
      (machineStock === 'in_stock' && visibleStock !== 'in_stock') ||
      (visibleStock !== null &&
        machineStock !== null &&
        visibleStock !== machineStock &&
        visibleStock !== 'unrecognized' &&
        machineStock !== 'unrecognized') ||
      visibleStock === 'unrecognized' ||
      machineStock === 'unrecognized';
    if (stockConflict) {
      return this.fail('AVAILABILITY_CONFLICT', 'primary stock representations conflict or are unrecognized', 'availability');
    }

    let stockState: Stock | 'backorder' | null = null;
    if (visibleStock !== null) stockState = visibleStock as Stock | 'backorder';
    else if (machineStock !== null) stockState = machineStock as Stock | 'backorder';
    if (stockState === null) {
      return this.fail('AVAILABILITY_UNKNOWN', 'missing or unrecognized stock representation without explicit loss', 'availability');
    }

    // Condition resolution.
    let condition: Condition = 'unknown';
    const conditionAttrs: Record<string, string> = {};
    if (conditionEvidence.condition === 'new') {
      if (conditionEvidence.nonnewNotice) {
        return this.fail('CONDITION_CONFLICT', 'NewCondition is contradicted by a primary nonnew sale notice', 'condition');
      }
      condition = 'new';
    } else if (conditionEvidence.condition === 'used') {
      condition = 'used';
    } else if (conditionEvidence.condition === 'refurbished') {
      condition = 'refurbished';
    } else if (conditionEvidence.nonnewNotice) {
      condition = 'unknown';
      conditionAttrs.conditionReason = 'nonnew';
    }

    const baseAttrs: Record<string, string> = { manufacturerPn: EXPECTED_PN, ...conditionAttrs };
    if (region.regionStatus !== 'verified') baseAttrs.regionStatus = region.regionStatus;
    const regionEvidence = region.regionEvidence;

    // Basket contradiction on negative/preorder stock: an enabled ordinary immediate purchase conflicts.
    const stockIsPositive = stockState === 'in_stock';
    if (!stockIsPositive && basket.validOrdinary) {
      return this.fail('AVAILABILITY_CONFLICT', 'explicit stock loss or preorder contradicts an enabled ordinary basket', 'availability');
    }
    // Explicit restricted terms branch.
    if (restriction !== null) {
      // Validate truthful condition/stock/price fields; no ordinary amount is emitted on nonregular path.
      const ordinaryLanePresent =
        priceEvidence.priceTitleCount > 0 ||
        priceEvidence.pairCount > 0 ||
        priceEvidence.offerPriceCount > 0;
      if (
        ordinaryLanePresent &&
        (priceEvidence.priceTitleCount !== 1 ||
          priceEvidence.pairCount !== 1 ||
          priceEvidence.offerPriceCount !== 1)
      ) {
        return this.fail('PRICE_INVALID', 'ordinary price lane is incomplete or ambiguous', 'price');
      }
      const termsPrice = priceIncluded(priceEvidence, { ...basket, analyticsPresent: false }, capture);
      if (termsPrice.failure) {
        return this.fail('PRICE_INVALID', termsPrice.failure, 'price');
      }
      const row = this.buildRow(required, headingText, {
        condition: conditionEvidence.condition ?? condition,
        terms: restriction.terms,
        stock: stockState === 'backorder' ? 'out' : stockState,
        tax: termsPrice.tax,
        price: null,
        currency: termsPrice.currency,
        regionEvidence,
        attrs: {
          ...baseAttrs,
          ...(restriction.reason ? { termsReason: restriction.reason } : {}),
          ...(stockState === 'backorder' ? { stockReason: 'backorder' } : {}),
        },
      });
      return this.positiveOrNegativePage(row);
    }

    // Recognized ordinary negative stock branch (out/preorder/backorder).
    if (!stockIsPositive) {
      const negPrice = priceIncluded(priceEvidence, basket, capture);
      if (negPrice.failure) {
        return this.fail('PRICE_INVALID', negPrice.failure, 'price');
      }
      const row = this.buildRow(required, headingText, {
        condition: conditionEvidence.condition === 'new' || conditionEvidence.condition === 'used' || conditionEvidence.condition === 'refurbished'
          ? conditionEvidence.condition
          : condition,
        terms: 'unknown',
        stock: stockState === 'backorder' ? 'out' : stockState,
        tax: negPrice.tax,
        price: negPrice.price,
        currency: negPrice.currency,
        regionEvidence,
        attrs: {
          ...baseAttrs,
          ...(stockState === 'backorder' ? { stockReason: 'backorder' } : {}),
        },
      });
      return this.positiveOrNegativePage(row);
    }

    // Positive stock: validate condition and ordinary purchase/price contract.
    if (conditionEvidence.condition === null && !conditionEvidence.nonnewNotice) {
      return this.fail('CONDITION_MISSING', 'missing or unrecognized condition witness', 'condition');
    }
    if (condition !== 'new') {
      const conditionPrice = priceIncluded(priceEvidence, basket, capture);
      if (conditionPrice.failure) {
        return this.fail('PRICE_INVALID', conditionPrice.failure, 'price');
      }
      const row = this.buildRow(required, headingText, {
        condition: conditionEvidence.condition ?? condition,
        terms: 'regular',
        stock: 'in_stock',
        tax: conditionPrice.tax,
        price: conditionPrice.price,
        currency: conditionPrice.currency,
        regionEvidence,
        attrs: {
          ...baseAttrs,
          ...(conditionAttrs.conditionReason ? { conditionReason: conditionAttrs.conditionReason } : {}),
        },
      });
      return this.positiveOrNegativePage(row);
    }
    if (basket.validOrdinary === false) {
      return this.fail('BASKET_MISSING', basket.problem ?? 'ordinary basket control is invalid', 'basket');
    }
    const ordinaryPrice = priceIncluded(priceEvidence, basket, capture);
    if (ordinaryPrice.failure || ordinaryPrice.price === null) {
      return this.fail('PRICE_INVALID', ordinaryPrice.failure ?? 'ordinary current price missing', 'price');
    }
    const row = this.buildRow(required, headingText, {
      condition: 'new',
      terms: 'regular',
      stock: 'in_stock',
      tax: ordinaryPrice.tax,
      price: ordinaryPrice.price,
      currency: ordinaryPrice.currency,
      regionEvidence,
      attrs: { manufacturerPn: EXPECTED_PN, ...(region.regionStatus !== 'verified' ? { regionStatus: region.regionStatus } : {}) },
    });
    return this.positiveOrNegativePage(row);
  }

  private buildRow(
    required: DailyRequiredRequest,
    title: string,
    fields: {
      condition: Condition;
      terms: Terms;
      stock: Stock;
      tax: Tax;
      price: string | null;
      currency: string | null;
      regionEvidence: string;
      attrs: Record<string, string>;
    },
  ): Candidate {
    return {
      itemKey: required.productId,
      listingKey: required.productId,
      sellerKey: required.sellerKey,
      sellerName: 'KNS',
      url: required.url,
      title,
      brand: EXPECTED_BRAND,
      mpn: required.mpn,
      attrs: fields.attrs,
      condition: fields.condition,
      terms: fields.terms,
      tax: fields.tax,
      stock: fields.stock,
      price: fields.price,
      currency: fields.currency,
      shipping: null,
      regionEvidence: fields.regionEvidence,
      locator: required.key,
    };
  }

  private positiveOrNegativePage(candidate: Candidate): Page {
    return { rows: [candidate], next: [], declaredTotal: 1, terminal: true, issues: [] };
  }
}
