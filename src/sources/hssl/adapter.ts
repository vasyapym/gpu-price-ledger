import type {
  Adapter,
  Capture,
  DailyRequiredRequest,
  Issue,
  Page,
  SourceScope,
} from '../../domain/adapter.js';
import { normalizeMpn } from '../../domain/identity.js';
import { US_PRODUCT_ROUTES, type UsProductRoute } from '../../domain/us-routes.js';
import {
  pageFromIssues,
  runUsDecode,
  type UsExtractionContext,
} from '../us/adapter-support.js';
import {
  bcMessagePresent,
  parseBcStockCount,
  parseBcWithoutTaxPrice,
  readBcDataAssignments,
} from '../us/bigcommerce.js';
import {
  attr,
  collapseText,
  collapsedText,
  collapsedVisibleText,
  findFirst,
  findAll,
  findAllByClass,
  hasClass,
  resolveHttpUrl,
  tagName,
  type DomElement,
} from '../us/html.js';
import { parseStructuredUsd, parseUsdDisplay, sameUsdAmount, type UsdAmount } from '../us/money.js';
import {
  mapUsAvailability,
  mapUsCondition,
  nonBlank,
  rawSchemaValue,
  schemaTerm,
  type UsAvailability,
} from '../us/structured.js';

const ROUTE = US_PRODUCT_ROUTES.hssl;
const EXPECTED_SKU = 'HS-MSI-G506T-16V2CBP';
const EXPECTED_MPN = 'G506T-16V2CBP';
const EXPECTED_UPC = '824142445044';
const LOCATOR = 'dom:productView+microdata:Offer+BCData.product_attributes';

function boardTitleProblem(rawTitle: string): string | null {
  const title = collapseText(rawTitle);
  if (!title || title.length > 1024) return 'main title is missing or unbounded';
  if (!/\bmsi\b/i.test(title)) return 'main title does not identify MSI';
  if (/\b(asus|pny|gigabyte|zotac|palit|evga|sapphire|xfx)\b/i.test(title)) {
    return 'main title names another board brand';
  }
  const models = [...title.matchAll(/\brtx\s*(\d{4})(?:\s*(ti))?\b/gi)].map((match) => ({
    number: match[1]!,
    ti: Boolean(match[2]),
  }));
  if (models.length === 0 || models.some((model) => model.number !== '5060' || !model.ti)) {
    return 'main title does not identify RTX 5060 Ti';
  }
  const capacities = [...title.matchAll(/\b(\d{1,3})\s*GB\b/gi)].map((match) => match[1]!);
  if (capacities.length === 0 || capacities.some((value) => value !== '16')) {
    return 'main title does not identify 16 GB configuration';
  }
  const memory = [...title.matchAll(/\bgddr(\d+)\b/gi)].map((match) => match[1]!);
  if (memory.length === 0 || memory.some((value) => value !== '7')) {
    return 'main title does not identify GDDR7 memory';
  }
  if (/(?:pcie|pci express).*?(?:[34]\.0|gen\s*[34])/i.test(title) || /\b(?:pcie|pci express)\s*[34]\.0\b/i.test(title)) {
    return 'main title contradicts reviewed PCIe generation';
  }
  if (/\b(used|refurbished|recertified|open[\s-]*box|pre[\s-]*owned|renewed|laptop|notebook|accessory|cooler)\b/i.test(title)) {
    return 'main title carries a contradictory condition or non-board class';
  }
  const mpnTokens = [...title.matchAll(/\bG506[A-Z0-9-]*\b/gi)].map((match) => normalizeMpn(match[0]));
  if (mpnTokens.some((value) => value !== normalizeMpn(EXPECTED_MPN))) {
    return 'main title names a different G506 family manufacturer number';
  }
  return null;
}

interface ParsedOfferMicrodata {
  availability: UsAvailability | null;
  availabilityRaw: string;
  condition: 'new' | 'used' | 'refurbished' | 'unknown' | null;
  conditionRaw: string;
  price: UsdAmount | null;
  priceRaw: string;
  currency: string;
  formatted: UsdAmount | null;
  currencyMetaPresent: boolean;
  priceMetaPresent: boolean;
  vatIncludedRaw: string | null;
  materialKey: string;
}

function parseOfferMicrodata(offerElement: DomElement, issues: Issue[]): ParsedOfferMicrodata {
  const metaByProp = (prop: string): DomElement[] =>
    findAll(offerElement, (element) => tagName(element) === 'meta' && attr(element, 'itemprop') === prop);
  const meta = (prop: string): DomElement[] => metaByProp(prop);
  const firstContent = (prop: string): string | null => {
    const values = meta(prop)
      .map((element) => attr(element, 'content'))
      .filter((value): value is string => value !== undefined)
      .map((value) => collapseText(value));
    if (values.length === 0) return null;
    if (new Set(values.map((value) => value.toLowerCase())).size > 1) {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `microdata:Offer.${prop}`, detail: `replicated microdata ${prop} values disagree` });
    }
    return values[0] ?? null;
  };
  const availabilityRaw = firstContent('availability') ?? '';
  const availability = availabilityRaw ? mapUsAvailability(availabilityRaw) : null;
  if (availability === null) {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'microdata:Offer.availability', detail: 'microdata availability is missing or unrecognized' });
  }
  const conditionRaw = firstContent('itemCondition') ?? '';
  const condition = conditionRaw ? mapUsCondition(conditionRaw) : null;
  if (conditionRaw && condition !== 'new') {
    issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'microdata:Offer.itemCondition', detail: 'microdata itemCondition is not NewCondition' });
  }
  const priceRaw = firstContent('price') ?? '';
  const price = priceRaw ? parseStructuredUsd(priceRaw) : null;
  if (priceRaw && !price) {
    issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'microdata:Offer.price', detail: 'microdata structured price is malformed or nonpositive' });
  }
  const currency = (firstContent('priceCurrency') ?? '').toUpperCase();
  const currencyMetaPresent = firstContent('priceCurrency') !== null;
  if (currencyMetaPresent && currency !== 'USD') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'microdata:Offer.priceCurrency', detail: 'microdata priceCurrency is not USD' });
  }
  const vatIncludedRaw = firstContent('valueAddedTaxIncluded');
  if (vatIncludedRaw !== null && /^(?:true|1|yes)$/i.test(vatIncludedRaw)) {
    issues.push({ code: 'TAX_SEMANTICS_UNRESOLVED', severity: 'row', locator: 'microdata:Offer.valueAddedTaxIncluded', detail: 'microdata declares tax-inclusive amount while reviewing tax-excluded without-tax block' });
  }
  const priceNodes = findAll(offerElement, (element) => attr(element, 'data-product-price-without-tax') !== undefined);
  let formatted: UsdAmount | null = null;
  if (priceNodes.length === 0) {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'dom:price-section--withoutTax', detail: 'visible without-tax main price element is missing' });
  } else {
    for (const node of priceNodes) {
      const parsed = parseUsdDisplay(collapsedText(node));
      if (!parsed) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'visible main price is malformed' });
      } else if (formatted && !sameUsdAmount(formatted, parsed)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'replicated visible main prices disagree' });
      } else {
        formatted = parsed;
      }
    }
  }
  return {
    availability,
    availabilityRaw,
    condition,
    conditionRaw,
    price,
    priceRaw,
    currency,
    formatted,
    currencyMetaPresent,
    priceMetaPresent: priceRaw.length > 0,
    vatIncludedRaw,
    materialKey: JSON.stringify([
      availability,
      availabilityRaw,
      condition,
      conditionRaw,
      price?.minor ?? priceRaw,
      currency,
      formatted?.minor ?? null,
      vatIncludedRaw,
    ]),
  };
}

function extractHssl(ctx: UsExtractionContext): Page {
  const issues: Issue[] = [];
  const { inert, document, route, capture, scope } = ctx;

  // Reviewed HSSL North American storefront context, USD, and en-compatible page language.
  const html = findFirst(document, (element) => tagName(element) === 'html');
  const lang = html ? collapseText(attr(html, 'lang') ?? '').toLowerCase() : '';
  const siteNames = findAll(document, (element) => tagName(element) === 'meta')
    .filter((meta) => (attr(meta, 'property') ?? '').toLowerCase() === 'og:site_name')
    .map((meta) => collapseText(attr(meta, 'content') ?? ''));
  const usContextOk =
    /^en(?:-|$)/.test(lang) &&
    siteNames.length > 0 &&
    siteNames.every((name) => name.toUpperCase() === 'HSSL TECHNOLOGIES (NA)');
  if (!usContextOk) {
    issues.push({
      code: 'REGION_EVIDENCE_UNVERIFIED',
      severity: 'scope',
      locator: 'html[lang]+meta[og:site_name]',
      detail: 'reviewed HSSL Technologies (NA) US storefront context is missing or contradicted',
    });
  }

  // BigCommerce main product state bound by the complete text SKU.
  const assignments = readBcDataAssignments(inert, issues);
  const matching = assignments.filter(
    (assignment) => typeof assignment.attributes['sku'] === 'string' && assignment.attributes['sku'] === EXPECTED_SKU,
  );
  if (matching.length === 0) {
    if (assignments.length === 0) {
      if (!issues.some((issue) => issue.locator === 'BCData.product_attributes' || issue.locator === 'script:BCData')) {
        issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'BCData.product_attributes', detail: 'main BCData product state is missing' });
      }
    } else {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'BCData.product_attributes.sku', detail: 'BCData text SKU does not match reviewed whole SKU' });
    }
  }
  if (matching.length > 1) {
    const keys = new Set(matching.map((assignment) => JSON.stringify(assignment.attributes)));
    if (keys.size > 1) {
      issues.push({ code: 'AMBIGUOUS_MAIN_AUTHORITY', severity: 'scope', locator: 'BCData.product_attributes', detail: 'multiple BCData product states disagree' });
    }
  }
  const bcAttrs = matching[0]?.attributes ?? {};
  const bcSku = typeof bcAttrs['sku'] === 'string' ? bcAttrs['sku'] : '';
  if (bcSku !== EXPECTED_SKU) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'BCData.product_attributes.sku', detail: 'complete text SKU required' });
  }
  const bcMpn = typeof bcAttrs['mpn'] === 'string' ? bcAttrs['mpn'] : '';
  if (!bcMpn) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'BCData.product_attributes.mpn', detail: 'BigCommerce manufacturer number is missing' });
  } else if (normalizeMpn(bcMpn) !== normalizeMpn(EXPECTED_MPN)) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'BCData.product_attributes.mpn', detail: 'BigCommerce MPN differs from approved exact G506T-16V2CBP' });
  }
  const bcUpc = typeof bcAttrs['upc'] === 'string' ? bcAttrs['upc'].trim() : '';
  if (bcUpc !== EXPECTED_UPC) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.upc', detail: 'BigCommerce UPC differs from reviewed MSI UPC-A' });
  }

  // Main product container: the single schema.org/Product microdata wrapper enclosing the purchase state.
  const mainContainers = findAll(
    document,
    (element) =>
      tagName(element) === 'div' &&
      (attr(element, 'itemtype') ?? '').toLowerCase() === 'http://schema.org/product' &&
      findFirst(element, (child) => hasClass(child, 'productView')) !== null,
  );
  if (mainContainers.length !== 1) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'dom:Product', detail: 'single main Product microdata container is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const mainScope = mainContainers[0]!;

  // Visible title, SKU, Condition # New, and optional visible UPC.
  const titleNodes = findAll(document, (element) => tagName(element) === 'h1' && hasClass(element, 'productView-title'));
  const titleValues = [...new Set(titleNodes.map((node) => collapsedText(node)))];
  const title = titleValues[0] ?? '';
  if (titleValues.length === 0) {
    issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'dom:h1.productView-title', detail: 'visible main product title is missing' });
  } else if (titleValues.length > 1) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.productView-title', detail: 'repeated main titles disagree' });
  }
  if (title) {
    const problem = boardTitleProblem(title);
    if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.productView-title', detail: problem });
  }
  const skuBlocks = findAllByClass(document, 'mainother--sku').map((node) => collapsedText(node));
  const visibleSkuValues = skuBlocks
    .filter((value) => /^SKU\s*#/i.test(value))
    .map((value) => value.replace(/^SKU\s*#\s*/i, '').trim());
  const visibleConditionValues = skuBlocks
    .filter((value) => /^Condition\s*#/i.test(value))
    .map((value) => value.replace(/^Condition\s*#\s*/i, '').trim());
  if (visibleSkuValues.length === 0) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:SKU', detail: 'visible main SKU is missing' });
  }
  for (const value of visibleSkuValues) {
    if (value !== EXPECTED_SKU) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:SKU', detail: 'visible SKU does not equal the complete reviewed text SKU' });
    }
  }
  if (visibleConditionValues.length === 0) {
    issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'dom:Condition', detail: 'visible main product condition field is missing' });
  }
  for (const value of visibleConditionValues) {
    if (value.toLowerCase() !== 'new') {
      issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'dom:Condition', detail: 'visible main product condition is not New' });
    }
  }
  const mainScopeText = collapsedVisibleText(mainScope);
  for (const match of mainScopeText.matchAll(/\bUPC:\s*([A-Za-z0-9-]+)/gi)) {
    if ((match[1] ?? '').trim() !== EXPECTED_UPC) {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:UPC', detail: 'visible UPC differs from reviewed MSI UPC-A' });
    }
  }

  // Microdata Offer (primary availability/condition/currency/price witness) and BCData price.
  const offerElements = findAll(
    mainScope,
    (element) => attr(element, 'itemprop') === 'offers' && findFirst(element, (child) => tagName(child) === 'meta') !== null,
  );
  if (offerElements.length === 0) {
    issues.push({ code: 'NO_OFFER_JSONLD', severity: 'scope', locator: 'microdata:Offer', detail: 'main microdata Offer is missing' });
  }
  const offers = offerElements.map((element) => parseOfferMicrodata(element, issues));
  if (offers.length > 1 && new Set(offers.map((offer) => offer.materialKey)).size > 1) {
    issues.push({ code: 'AMBIGUOUS_OFFER', severity: 'scope', locator: 'microdata:Offer', detail: 'multiple microdata Offer instances disagree' });
  }
  const offer = offers[0] ?? null;
  if (offer && offer.conditionRaw === '') {
    issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'microdata:Offer.itemCondition', detail: 'microdata itemCondition is missing' });
  }
  if (offer && !offer.currencyMetaPresent) {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'microdata:Offer.priceCurrency', detail: 'microdata priceCurrency is missing' });
  }
  const bcPrice = parseBcWithoutTaxPrice(bcAttrs['price']);
  if (!bcPrice.ok) {
    issues.push({ code: bcPrice.code, severity: 'row', locator: bcPrice.locator, detail: bcPrice.detail });
  } else {
    if (offer?.price && !sameUsdAmount(offer.price, bcPrice.price.value)) {
      issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'microdata:Offer.price', detail: 'microdata Offer price disagrees with BCData without-tax price' });
    }
    if (offer?.formatted && !sameUsdAmount(offer.formatted, bcPrice.price.formatted)) {
      issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'visible main price disagrees with BCData formatted price' });
    }
    if (offer?.price && offer.formatted && !sameUsdAmount(offer.price, offer.formatted)) {
      issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'microdata:Offer.price', detail: 'microdata structured price disagrees with rendered price' });
    }
  }
  if (offer && !offer.priceMetaPresent) {
    issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'microdata:Offer.price', detail: 'microdata structured price is missing' });
  }

  // Visible In Stock / out state and BCData state/stock/purchasability.
  const iconTexts = findAllByClass(mainScope, 'icon--textmain').map((node) => collapsedVisibleText(node).toLowerCase());
  const visibleInStock = iconTexts.some((value) => value === 'in stock');
  const visibleOutText = /\bout of stock\b/i.test(mainScopeText);
  const visiblePreorder = /\bpre-?order\b/i.test(mainScopeText);
  const branch = offer?.availability ?? null;
  const bcInstock = bcAttrs['instock'];
  const bcPurchasable = bcAttrs['purchasable'];
  const bcStock = parseBcStockCount(bcAttrs['stock']);
  const tax: 'excluded' | 'unknown' = branch === 'in_stock' || branch === 'preorder' || (branch === 'out' && bcPrice.ok) ? 'excluded' : 'unknown';

  let stock: 'in_stock' | 'out' | 'preorder' | 'unknown' = 'unknown';
  let effectivePrice: UsdAmount | null = offer?.price ?? null;
  if (branch === 'in_stock') {
    stock = 'in_stock';
    if (!visibleInStock) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:icon--textmain', detail: 'visible In Stock evidence is missing' });
    }
    if (visibleOutText || visiblePreorder) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:productView', detail: 'visible out/preorder wording contradicts InStock microdata' });
    }
    if (bcInstock !== true || bcPurchasable !== true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'InStock requires BCData instock:true and purchasable:true' });
    }
    if (bcMessagePresent(bcAttrs['stock_message']) || bcMessagePresent(bcAttrs['purchasing_message'])) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock_message', detail: 'positive stock state carries a conflicting availability message' });
    }
    if (bcMessagePresent(bcAttrs['call_for_price_message'])) {
      issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'BCData.product_attributes.call_for_price_message', detail: 'call-for-price message is not an ordinary public price' });
    }
    if (bcStock.kind === 'invalid') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'structured stock value is malformed' });
    } else if (bcStock.kind === 'integer' && bcStock.value <= 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'in-stock item has a nonpositive structured stock count' });
    }
    const stockTexts = findAll(mainScope, (element) => attr(element, 'data-product-stock') !== undefined)
      .map((node) => collapsedText(node))
      .filter((text) => text.length > 0);
    for (const text of stockTexts) {
      if (!/^(?:0|[1-9]\d*)$/.test(text) || Number(text) <= 0) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'displayed stock count is positive-invalid or malformed' });
      } else if (bcStock.kind === 'integer' && Number(text) !== bcStock.value) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'displayed stock count disagrees with structured count' });
      } else if (bcStock.kind !== 'integer') {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'displayed count has no agreeing structured stock count' });
      }
    }
    // Direct Add To Cart cart form, no quote-only / account-only / minimum > 1 restriction.
    const forms = findAll(mainScope, (element) => tagName(element) === 'form' && attr(element, 'data-cart-item-add') !== undefined);
    if (forms.length !== 1) {
      issues.push({ code: 'PURCHASE_PATH_MISSING', severity: 'row', locator: 'form[data-cart-item-add]', detail: 'single main direct Add To Cart form is missing or ambiguous' });
    } else {
      const form = forms[0]!;
      const action = resolveHttpUrl(attr(form, 'action') ?? '', capture.finalUrl);
      const method = (attr(form, 'method') ?? '').toLowerCase();
      const hiddenActions = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'action')
        .map((input) => (attr(input, 'value') ?? '').trim().toLowerCase());
      const productIds = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'product_id')
        .map((input) => (attr(input, 'value') ?? '').trim());
      const submit = findAll(form, (element) => attr(element, 'id') === 'form-action-addToCart')[0] ?? null;
      const submitLabel = submit ? collapseText(attr(submit, 'value') ?? '') : '';
      if (
        action !== 'https://hssl.us/cart.php' ||
        method !== 'post' ||
        !hiddenActions.includes('add') ||
        !productIds.some((value) => /^[1-9]\d*$/.test(value)) ||
        !/^add to cart$/i.test(submitLabel)
      ) {
        issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'form[data-cart-item-add]', detail: 'main purchase form is not the reviewed direct Add To Cart path' });
      }
      const qtyInputs = findAll(form, (element) => {
        if (tagName(element) !== 'input') return false;
        const name = (attr(element, 'name') ?? '').toLowerCase();
        return name.startsWith('qty');
      });
      if (qtyInputs.length === 0) {
        issues.push({ code: 'PURCHASE_PATH_MISSING', severity: 'row', locator: 'form:qty', detail: 'single-unit quantity input is missing' });
      }
      for (const input of qtyInputs) {
        for (const key of ['min', 'data-quantity-min']) {
          const rawMin = attr(input, key);
          if (rawMin === undefined) continue;
          if (!/^(?:0|[1-9]\d*)$/.test(rawMin.trim()) || Number(rawMin.trim()) > 1) {
            issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: `form:qty[${key}]`, detail: 'quantity minimum greater than one or malformed is not an ordinary single-unit offer' });
          }
        }
        const rawValue = attr(input, 'value');
        if (rawValue !== undefined && !/^[1-9]\d*$/.test(rawValue.trim())) {
          issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'form:qty[value]', detail: 'quantity default is not a positive integer' });
        }
      }
    }
    if (/\b(?:request\s+a\s+quote|add\s+to\s+quote|get\s+a\s+quote|quote\s+required|quote[\s-]*only|account\s+required|approved\s+account|business\s+account|entitlement|log\s*in\s+to\s+(?:see|view)|login\s+to\s+(?:see|view)|members?\s+only|contract\s+price|negotiated\s+price\s+only|minimum\s+(?:order|quantity|qty)\s*(?:of|:)?\s*[2-9]\d*|moq\s*(?:of|:)?\s*[2-9]\d*)\b/i.test(mainScopeText)) {
      issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'dom:Product', detail: 'main product purchase panel carries a quote/account/member/minimum restriction' });
    }
  } else if (branch === 'out') {
    stock = 'out';
    if (bcInstock !== false || bcPurchasable !== false) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'OutOfStock microdata requires explicit BCData instock:false and purchasable:false' });
    }
    if (bcStock.kind === 'integer' && bcStock.value !== 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'out-of-stock item shows a positive structured count' });
    } else if (bcStock.kind === 'invalid') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'structured stock value is malformed' });
    }
    if (visibleInStock) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:icon--textmain', detail: 'visible In Stock contradicts OutOfStock microdata' });
    }
    if (!visibleOutText && !visiblePreorder) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:productView', detail: 'visible out-of-stock state is missing' });
    }
    if (bcPrice.ok) {
      effectivePrice = bcPrice.price.value;
    } else if (Object.hasOwn(bcAttrs, 'price') && typeof bcAttrs['price'] === 'object' && bcAttrs['price'] !== null && Object.hasOwn(bcAttrs['price'] as object, 'without_tax')) {
      issues.push({ code: bcPrice.code, severity: 'row', locator: bcPrice.locator, detail: bcPrice.detail });
    }
  } else if (branch === 'preorder') {
    stock = 'preorder';
    if (bcInstock === true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'PreOrder conflicts with BCData instock:true' });
    } else if (bcInstock !== false) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'explicit non-conflicting preorder state is missing' });
    }
    if (!visiblePreorder || visibleInStock || visibleOutText) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:productView', detail: 'visible availability does not match explicit preorder branch' });
    }
    if (!bcPrice.ok) {
      issues.push({ code: bcPrice.code, severity: 'row', locator: bcPrice.locator, detail: bcPrice.detail });
    } else {
      effectivePrice = bcPrice.price.value;
    }
    if (!offer?.price) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'microdata:Offer.price', detail: 'preorder advertised amount is missing' });
    }
  } else {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'microdata:Offer.availability', detail: 'availability is missing, backordered or unrecognized' });
  }

  if (issues.length > 0) return pageFromIssues(issues, null);
  if (title.length === 0 || (stock !== 'out' && !effectivePrice)) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: LOCATOR, detail: 'main product authorities could not be assembled' });
    return pageFromIssues(issues, null);
  }

  const row = {
    itemKey: route.productId,
    listingKey: route.listingKey,
    sellerKey: route.sellerKey,
    sellerName: route.sellerName,
    url: route.url,
    title,
    brand: 'MSI',
    mpn: route.mpn,
    attrs: {
      productId: route.productId,
      sku: bcSku,
      visibleSku: visibleSkuValues[0] ?? '',
      mpn: bcMpn,
      upc: bcUpc,
      visibleCondition: visibleConditionValues[0] ?? '',
      availabilityRaw: offer?.availabilityRaw ?? '',
      conditionRaw: offer?.conditionRaw ?? '',
      regionStatus: usContextOk ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED',
      priceBasis: 'bigcommerce_without_tax+microdata_offer+visible_main',
      taxBasis: tax === 'excluded' ? 'without_tax' : 'unknown',
      locator: LOCATOR,
    },
    condition: 'new' as const,
    terms: 'regular' as const,
    tax,
    stock,
    price: effectivePrice?.decimal ?? null,
    currency: 'USD',
    shipping: null,
    regionEvidence: 'US-online',
    locator: LOCATOR,
  };
  return pageFromIssues([], row);
}

export class HsslAdapter implements Adapter {
  readonly key = ROUTE.sourceKey;
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    return runUsDecode(ROUTE, scope, capture, null, extractHssl);
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    return runUsDecode(ROUTE, scope, capture, required, extractHssl);
  }
}

export const HSSL_ROUTE: UsProductRoute = ROUTE;
