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
  parseBcStockCount,
  parseBcWithoutTaxPrice,
  readBcDataAssignments,
  bcMessagePresent,
} from '../us/bigcommerce.js';
import {
  attr,
  childElements,
  collapseText,
  collapsedText,
  collapsedVisibleText,
  closest,
  findFirst,
  findAll,
  findAllByClass,
  findFirstByClass,
  hasClass,
  isElement,
  parentElement,
  resolveHttpUrl,
  tagName,
  textContent,
  type DomElement,
} from '../us/html.js';
import {
  parseStructuredUsd,
  parseUsdDisplay,
  sameUsdAmount,
  type UsdAmount,
} from '../us/money.js';
import {
  collectJsonLdProducts,
  flattenOffers,
  isOfferType,
  isRecord,
  mapUsAvailability,
  mapUsCondition,
  nonBlank,
  parseJsonLdScripts,
  rawSchemaValue,
  type JsonRecord,
  type UsAvailability,
  type UsCondition,
} from '../us/structured.js';
import { evaluatePriceValidUntil } from '../us/validity.js';

const ROUTE = US_PRODUCT_ROUTES.beachaudio;
const EXPECTED_UPC = '824142445044';
const EXPECTED_SPEC_MPN = 'G506T-16V2CBP';
const DESCRIPTIVE_MPN = 'rtx5060ti16gventus2xocblackplus';
const ALLOWED_HEADER_MPNS = new Set([normalizeMpn(EXPECTED_SPEC_MPN), normalizeMpn(DESCRIPTIVE_MPN)]);
const LOCATOR = 'dom:productView+BCData.product_attributes+jsonld:Product';

function boardTitleProblem(rawTitle: string): string | null {
  const title = collapseText(rawTitle);
  if (!title || title.length > 512) return 'main title is missing or unbounded';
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
  const capacities = [...title.matchAll(/\b(\d{1,3})\s*gb\b/gi)].map((match) => match[1]!);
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
  return null;
}

function readSpecRows(root: DomElement): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  const labels = findAll(root, (element) => tagName(element) === 'td' && hasClass(element, 'spec_item_label'));
  for (const label of labels) {
    const row = parentElement(label);
    if (!row || tagName(row) !== 'tr') continue;
    const labelText = collapsedText(label).toLowerCase();
    if (!labelText) continue;
    const cells = childElements(row).filter(
      (element) => tagName(element) === 'td' && hasClass(element, 'spec_item_value'),
    );
    const values = cells.map((cell) => collapsedText(cell));
    const existing = rows.get(labelText) ?? [];
    existing.push(...values);
    rows.set(labelText, existing);
  }
  return rows;
}

function checkSpecContradictions(rows: Map<string, string[]>, issues: Issue[]): void {
  const checkAll = (key: string, predicate: (value: string) => boolean, code: string, detail: string) => {
    for (const value of rows.get(key) ?? []) {
      if (!predicate(value)) issues.push({ code, severity: 'row', locator: `spec:${key}`, detail });
    }
  };
  checkAll('brand name', (v) => collapseText(v).toUpperCase() === 'MSI', 'IDENTITY_EVIDENCE_CONFLICT', 'spec brand contradicts MSI');
  checkAll('manufacturer', (v) => collapseText(v).toUpperCase() === 'MSI', 'IDENTITY_EVIDENCE_CONFLICT', 'spec manufacturer contradicts MSI');
  checkAll('standard memory', (v) => collapseText(v).toUpperCase().replace(/\s+/g, '') === '16GB', 'IDENTITY_EVIDENCE_CONFLICT', 'spec memory capacity contradicts 16 GB');
  checkAll('memory technology', (v) => collapseText(v).toUpperCase() === 'GDDR7', 'IDENTITY_EVIDENCE_CONFLICT', 'spec memory technology contradicts GDDR7');
  checkAll('host interface', (v) => {
    const upper = collapseText(v).toUpperCase();
    return !/(?:4\.0|3\.0|GEN\s*4|GEN\s*3)/.test(upper) && /(?:5\.0|GEN\s*5|PCIE\s*5)/.test(upper);
  }, 'IDENTITY_EVIDENCE_CONFLICT', 'spec host interface contradicts PCIe 5.0');
  checkAll('product type', (v) => /graphic card/i.test(v), 'IDENTITY_EVIDENCE_CONFLICT', 'spec product type is not a graphic card');
  checkAll('product line', (v) => collapseText(v).toUpperCase().includes('VENTUS 2X OC PLUS'), 'IDENTITY_EVIDENCE_CONFLICT', 'spec product line contradicts VENTUS 2X OC PLUS');
  checkAll('product name', (v) => collapseText(v).toUpperCase().includes('VENTUS 2X OC PLUS') && /graphic card/i.test(v), 'IDENTITY_EVIDENCE_CONFLICT', 'spec product name contradicts reviewed model');
}

interface ParsedBeachOffer {
  availability: UsAvailability;
  condition: UsCondition;
  url: string | null;
  currency: string;
  price: UsdAmount | null;
  priceEmpty: boolean;
  sellerName: string | null;
  availabilityRaw: string;
  conditionRaw: string;
  validUntilRaw: string;
  materialKey: string;
}

function parseBeachOffer(
  offer: JsonRecord,
  ctx: UsExtractionContext,
  issues: Issue[],
): ParsedBeachOffer | null {
  if (Object.hasOwn(offer, '@type') && !isOfferType(offer['@type'])) {
    issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'structured offer is not an Offer' });
    return null;
  }
  const urlRaw = nonBlank(offer['url'], 2048);
  const urlResolved = urlRaw ? resolveHttpUrl(urlRaw, ctx.capture.finalUrl) : null;
  if (urlResolved !== ctx.route.url) {
    issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'jsonld:offers.url', detail: 'structured Offer URL is not the exact reviewed route' });
  }
  const currencyRaw = typeof offer['priceCurrency'] === 'string' ? offer['priceCurrency'].normalize('NFKC').trim() : '';
  if (currencyRaw !== 'USD') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.priceCurrency', detail: 'explicit USD offer currency required' });
  }
  const rawPrice = offer['price'];
  let price: UsdAmount | null = null;
  let priceEmpty = false;
  if (typeof rawPrice === 'string' && rawPrice.normalize('NFKC').trim() === '') {
    priceEmpty = true;
  } else if (rawPrice === undefined || rawPrice === null) {
    priceEmpty = true;
  } else {
    price = parseStructuredUsd(rawPrice);
    if (!price) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'jsonld:offers.price', detail: 'structured Offer price is malformed or nonpositive' });
    }
  }
  const rawCondition = rawSchemaValue(offer['itemCondition']);
  const condition = mapUsCondition(offer['itemCondition']);
  if (condition !== 'new') {
    issues.push({
      code: 'CONDITION_UNKNOWN',
      severity: 'row',
      locator: 'jsonld:offers.itemCondition',
      detail: condition === null ? 'explicit NewCondition required' : 'used/refurbished or unrecognized condition is not eligible',
    });
  }
  const rawAvailability = rawSchemaValue(offer['availability']);
  const availability = mapUsAvailability(offer['availability']);
  if (availability === null) {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'explicit recognized availability required' });
  }
  let sellerName: string | null = null;
  if (offer['seller'] !== undefined && offer['seller'] !== null) {
    const seller = offer['seller'];
    const name = isRecord(seller) ? nonBlank(seller['name'], 256) : nonBlank(seller, 256);
    sellerName = name;
    if (!name || name.toLowerCase() !== 'beach audio') {
      issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.seller', detail: 'offer seller conflicts with reviewed Beach Audio direct store' });
    }
  }
  const validity = evaluatePriceValidUntil(offer['priceValidUntil'], ctx.capture, ctx.scope.timezone);
  if (validity === 'expired') {
    issues.push({ code: 'PRICE_EXPIRED', severity: 'row', locator: 'jsonld:offers.priceValidUntil', detail: 'explicit offer validity has expired relative to capture time' });
  } else if (validity === 'invalid') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.priceValidUntil', detail: 'explicit offer validity is malformed' });
  }
  return {
    availability: availability ?? 'unknown',
    condition: condition ?? 'unknown',
    url: urlResolved,
    currency: currencyRaw,
    price,
    priceEmpty,
    sellerName,
    availabilityRaw: rawAvailability,
    conditionRaw: rawCondition,
    validUntilRaw: typeof offer['priceValidUntil'] === 'string' ? offer['priceValidUntil'].trim() : '',
    materialKey: JSON.stringify([
      urlResolved,
      currencyRaw,
      price?.minor ?? (priceEmpty ? 'empty' : 'invalid'),
      condition,
      availability,
      sellerName?.toLowerCase() ?? '',
      typeof offer['priceValidUntil'] === 'string' ? offer['priceValidUntil'].trim() : null,
    ]),
  };
}

function extractBeachAudio(ctx: UsExtractionContext): Page {
  const issues: Issue[] = [];
  const { inert, document, route, capture, scope } = ctx;

  // Reviewed US storefront context (not inferred from the .com suffix or scope.region null).
  const html = findFirst(document, (element) => tagName(element) === 'html');
  const lang = html ? collapseText(attr(html, 'lang') ?? '').toLowerCase() : '';
  const siteNames = findAll(document, (element) => tagName(element) === 'meta')
    .filter((meta) => (attr(meta, 'property') ?? '').toLowerCase() === 'og:site_name')
    .map((meta) => collapseText(attr(meta, 'content') ?? ''));
  const usContextOk =
    /^en(?:-|$)/.test(lang) &&
    siteNames.length > 0 &&
    siteNames.every((name) => name.toLowerCase() === 'beach audio');
  if (!usContextOk) {
    issues.push({
      code: 'REGION_EVIDENCE_UNVERIFIED',
      severity: 'scope',
      locator: 'html[lang]+meta[og:site_name]',
      detail: 'reviewed Beach Audio US storefront context is missing or contradicted',
    });
  }

  // Inline BigCommerce state, bound to the main BigCommerce SKU. Repeated identical assignments are allowed.
  const assignments = readBcDataAssignments(inert, issues);
  const matching = assignments.filter(
    (assignment) => typeof assignment.attributes['sku'] === 'string' && assignment.attributes['sku'] === route.productId,
  );
  if (matching.length === 0) {
    if (assignments.length === 0) {
      if (!issues.some((issue) => issue.locator === 'BCData.product_attributes' || issue.locator === 'script:BCData')) {
        issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'BCData.product_attributes', detail: 'main BCData product state is missing' });
      }
    } else {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'BCData.product_attributes.sku', detail: 'BCData SKU does not match reviewed main product ID' });
    }
  }
  if (matching.length > 1) {
    const keys = new Set(matching.map((assignment) => JSON.stringify(assignment.attributes)));
    if (keys.size > 1) {
      issues.push({ code: 'AMBIGUOUS_MAIN_AUTHORITY', severity: 'scope', locator: 'BCData.product_attributes', detail: 'multiple BCData product states disagree' });
    }
  }
  const bc = matching[0] ?? null;
  const bcAttrs = bc?.attributes ?? {};
  if (typeof bcAttrs['mpn'] !== 'string' || !ALLOWED_HEADER_MPNS.has(normalizeMpn(bcAttrs['mpn']))) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'BCData.product_attributes.mpn', detail: 'BigCommerce MPN position is missing or not an allowed reviewed spelling' });
  }
  const bcUpc = typeof bcAttrs['upc'] === 'string' ? bcAttrs['upc'].trim() : '';
  if (bcUpc !== EXPECTED_UPC) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.upc', detail: 'BigCommerce UPC does not match reviewed MSI UPC-A' });
  }

  // JSON-LD Product/Offer authority, bound by main SKU and exact reviewed destination.
  const ldRoots = parseJsonLdScripts(inert, issues);
  const allProducts = collectJsonLdProducts(ldRoots);
  const mainProducts = allProducts.filter((product) => {
    const sku = product['sku'];
    const skuMatch = typeof sku === 'string' && sku === route.productId;
    const offerInfo = flattenOffers(product['offers']).offers;
    const offerUrlMatch = offerInfo.some((offer) => {
      const raw = nonBlank(offer['url'], 2048);
      return raw !== null && resolveHttpUrl(raw, capture.finalUrl) === route.url;
    });
    const idValues = [product['url'], product['@id']];
    const idMatch = idValues.some((value) => {
      const raw = nonBlank(value, 2048);
      return raw !== null && resolveHttpUrl(raw, capture.finalUrl) === route.url;
    });
    return skuMatch || offerUrlMatch || idMatch;
  });
  if (mainProducts.length === 0) {
    issues.push({ code: 'NO_PRODUCT_JSONLD', severity: 'scope', locator: 'jsonld:Product', detail: 'no Product JSON-LD bound to reviewed product/route' });
  }

  const productMaterialKeys = new Set<string>();
  const offers: ParsedBeachOffer[] = [];
  let jsonLdMpnRaw: string | null = null;
  for (const product of mainProducts) {
    const sku = product['sku'];
    if (typeof sku !== 'string' || sku !== route.productId) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'jsonld:Product.sku', detail: 'JSON-LD Product SKU is not the reviewed main product ID' });
    }
    const name = nonBlank(product['name'], 1024);
    if (!name) {
      issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'jsonld:Product.name', detail: 'JSON-LD Product name is missing' });
    } else {
      const problem = boardTitleProblem(name);
      if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'jsonld:Product.name', detail: problem });
    }
    const brandValue = product['brand'];
    const brandName = isRecord(brandValue) ? nonBlank(brandValue['name'], 128) : nonBlank(brandValue, 128);
    if (!brandName || brandName.toUpperCase() !== 'MSI') {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'jsonld:Product.brand', detail: 'JSON-LD brand does not match MSI' });
    }
    const mpn = nonBlank(product['mpn'], 256);
    if (!mpn) {
      issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'jsonld:Product.mpn', detail: 'JSON-LD MPN is missing' });
    } else if (!ALLOWED_HEADER_MPNS.has(normalizeMpn(mpn))) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'jsonld:Product.mpn', detail: 'JSON-LD MPN is not an allowed reviewed spelling for this SKU' });
    } else {
      jsonLdMpnRaw = collapseText(mpn);
    }
    const offerInfo = flattenOffers(product['offers']);
    if (offerInfo.unsupported) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'unsupported aggregate/non-Offer JSON-LD offer object' });
    }
    if (offerInfo.offers.length === 0) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'Product JSON-LD has no Offer' });
    }
    for (const offer of offerInfo.offers) {
      const parsed = parseBeachOffer(offer, ctx, issues);
      if (parsed) offers.push(parsed);
    }
    productMaterialKeys.add(JSON.stringify([sku, name, brandName, mpn ? normalizeMpn(mpn) : null]));
  }
  if (productMaterialKeys.size > 1) {
    issues.push({ code: 'AMBIGUOUS_MAIN_AUTHORITY', severity: 'scope', locator: 'jsonld:Product', detail: 'multiple main Product JSON-LD authorities disagree' });
  }
  if (offers.length > 1) {
    const keys = new Set(offers.map((offer) => offer.materialKey));
    if (keys.size > 1) {
      issues.push({ code: 'AMBIGUOUS_OFFER', severity: 'scope', locator: 'jsonld:Product.offers', detail: 'multiple current Offer entries disagree on material facts' });
    }
  }
  const offer = offers[0] ?? null;

  // Main DOM scope: bound by the unique main SKU marker, with repeated identical price blocks allowed.
  const skuNodes = findAll(document, (element) => attr(element, 'data-product-sku') !== undefined);
  if (skuNodes.length === 0) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:data-product-sku', detail: 'visible main SKU marker is missing' });
  }
  for (const node of skuNodes) {
    if (collapsedText(node) !== route.productId) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:data-product-sku', detail: 'visible main SKU differs from reviewed product ID' });
    }
  }
  const anchor = skuNodes[0] ?? null;
  const mainScope =
    (anchor ? closest(anchor, (element) => hasClass(element, 'productView-scope')) : null) ??
    (anchor ? closest(anchor, (element) => hasClass(element, 'productView')) : null) ??
    findFirst(document, (element) => hasClass(element, 'productView-scope')) ??
    document;

  const titles = findAll(mainScope, (element) => tagName(element) === 'h1' && hasClass(element, 'productView-title'));
  const titleValues = [...new Set(titles.map((node) => collapsedText(node)))];
  let title = titleValues[0] ?? '';
  if (titleValues.length === 0) {
    issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'dom:h1.productView-title', detail: 'visible main product title is missing' });
    title = '';
  } else if (titleValues.length > 1) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.productView-title', detail: 'repeated main titles disagree' });
  }
  if (title) {
    const problem = boardTitleProblem(title);
    if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.productView-title', detail: problem });
  }
  const brandNodes = findAllByClass(mainScope, 'productView-brand');
  for (const brandNode of brandNodes) {
    const brandText = collapsedText(brandNode).toUpperCase();
    if (brandText && brandText !== 'MSI') {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:productView-brand', detail: 'visible brand contradicts MSI' });
    }
  }
  const headerMpnNodes = findAll(mainScope, (element) => attr(element, 'data-product-mpn') !== undefined);
  const headerMpnValues = headerMpnNodes.map((node) => collapsedText(node));
  if (headerMpnValues.length === 0) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'dom:data-product-mpn', detail: 'visible header MPN is missing' });
  }
  for (const node of headerMpnNodes) {
    const value = collapsedText(node);
    if (!ALLOWED_HEADER_MPNS.has(normalizeMpn(value))) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'dom:data-product-mpn', detail: 'header MPN is not an allowed reviewed spelling' });
    }
    const original = attr(node, 'data-original-mpn');
    if (original !== undefined && !ALLOWED_HEADER_MPNS.has(normalizeMpn(original))) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'dom:data-original-mpn', detail: 'header original MPN is not an allowed reviewed spelling' });
    }
  }

  // Specification table Manufacturer Part Number row in main description, not a cross-sell table.
  const descriptionScope =
    findFirst(mainScope, (element) => attr(element, 'id') === 'tab-description') ??
    findFirst(mainScope, (element) => hasClass(element, 'productView-description'));
  let specMpnRaw = '';
  if (descriptionScope) {
    const specRows = readSpecRows(descriptionScope);
    const mpnRows = specRows.get('manufacturer part number') ?? [];
    if (mpnRows.length === 0) {
      issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'spec:Manufacturer Part Number', detail: 'main description Manufacturer Part Number row is missing' });
    } else {
      const normalized = [...new Set(mpnRows.map((value) => normalizeMpn(value)))];
      if (normalized.length > 1) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'spec:Manufacturer Part Number', detail: 'duplicated spec rows conflict' });
      } else if (normalized[0] !== normalizeMpn(EXPECTED_SPEC_MPN)) {
        issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'spec:Manufacturer Part Number', detail: 'spec Manufacturer Part Number differs from reviewed MSI number' });
      } else {
        specMpnRaw = mpnRows[0] ?? '';
      }
    }
    checkSpecContradictions(specRows, issues);
  } else {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'spec:Manufacturer Part Number', detail: 'main description specification table is missing' });
  }

  // Branch state: InStock + explicit out/preorder or unknown failure.
  const branch = offer?.availability ?? 'unknown';
  const bcInstock = bcAttrs['instock'];
  const bcPurchasable = bcAttrs['purchasable'];
  const bcStock = parseBcStockCount(bcAttrs['stock']);
  const visibleAvailabilityNodes = findAllByClass(mainScope, 'productView-info-value--availability');
  const visibleAvailability = visibleAvailabilityNodes.map((node) => collapsedVisibleText(node));
  const visibleStockNodes = findAll(mainScope, (element) => attr(element, 'data-product-stock') !== undefined);
  const visibleStockTexts = visibleStockNodes.map((node) => collapsedText(node));
  const visiblePriceNodes = findAll(mainScope, (element) => attr(element, 'data-product-price-without-tax') !== undefined);
  const visiblePriceAmounts: UsdAmount[] = [];
  for (const node of visiblePriceNodes) {
    const parsed = parseUsdDisplay(collapsedText(node));
    if (!parsed) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'visible without-tax main price is malformed' });
    } else {
      visiblePriceAmounts.push(parsed);
    }
  }
  if (new Set(visiblePriceAmounts.map((amount) => amount.minor)).size > 1) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'replicated visible main prices disagree' });
  }

  // Shared identity / visible stock cross-checks that stay source-specific.
  const bcPriceParsed = parseBcWithoutTaxPrice(bcAttrs['price']);

  let tax: 'excluded' | 'unknown' = 'unknown';
  let effectivePrice: UsdAmount | null = null;
  let stock: 'in_stock' | 'out' | 'preorder' | 'unknown' = 'unknown';
  let availabilityRaw = offer?.availabilityRaw ?? '';
  const conditionRaw = offer?.conditionRaw ?? '';

  if (branch === 'in_stock') {
    tax = 'excluded';
    stock = 'in_stock';
    if (bcInstock !== true || bcPurchasable !== true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'InStock Offer requires BCData instock:true and purchasable:true' });
    }
    if (bcMessagePresent(bcAttrs['stock_message']) || bcMessagePresent(bcAttrs['purchasing_message'])) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock_message', detail: 'positive stock state carries an unavailable/restriction message' });
    }
    if (bcMessagePresent(bcAttrs['call_for_price_message'])) {
      issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'BCData.product_attributes.call_for_price_message', detail: 'call-for-price terms are not an ordinary public price' });
    }
    if (!bcPriceParsed.ok) {
      issues.push({ code: bcPriceParsed.code, severity: 'row', locator: bcPriceParsed.locator, detail: bcPriceParsed.detail });
    } else {
      if (!sameUsdAmount(offer?.price ?? null, bcPriceParsed.price.value)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.price.without_tax.value', detail: 'BCData without-tax price disagrees with JSON-LD Offer price' });
      }
      for (const amount of visiblePriceAmounts) {
        if (!sameUsdAmount(amount, bcPriceParsed.price.value)) {
          issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'visible main price disagrees with structured authorities' });
        }
      }
      effectivePrice = bcPriceParsed.price.value;
    }
    if (visiblePriceNodes.length === 0) {
      issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'visible identified without-tax main price block is missing' });
    }
    if (bcStock.kind === 'invalid') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'structured stock count is malformed' });
    } else if (bcStock.kind === 'integer' && bcStock.value <= 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'in-stock product has a nonpositive structured count' });
    }
    for (const field of ['available_to_sell', 'available_on_hand'] as const) {
      if (bcAttrs[field] !== undefined && bcAttrs[field] !== null) {
        const parsed = parseBcStockCount(bcAttrs[field]);
        if (parsed.kind === 'invalid') {
          issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: `BCData.product_attributes.${field}`, detail: 'structured availability counter is malformed' });
        } else if (parsed.kind === 'integer' && bcStock.kind === 'integer' && parsed.value !== bcStock.value) {
          issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: `BCData.product_attributes.${field}`, detail: 'structured stock counters disagree' });
        }
      }
    }
    let displayedCount: number | null = null;
    for (const text of visibleStockTexts) {
      if (text === '') continue;
      if (!/^(?:0|[1-9]\d*)$/.test(text)) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'displayed stock count is malformed' });
        continue;
      }
      const parsedCount = Number(text);
      if (displayedCount !== null && displayedCount !== parsedCount) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'replicated displayed stock counts disagree' });
      }
      displayedCount = parsedCount;
    }
    if (displayedCount !== null) {
      if (displayedCount <= 0) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'in-stock product displays a nonpositive count' });
      }
      if (bcStock.kind !== 'integer') {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'displayed count has no agreeing structured stock count' });
      } else if (displayedCount !== bcStock.value) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'displayed count disagrees with structured stock count' });
      }
    }
    if (visibleAvailability.length === 0) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'visible main availability text is missing' });
    } else {
      if (visibleAvailability.some((value) => /out of stock|pre-?order|back\s*order|unavailable|special order/i.test(value))) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'visible availability contradicts positive in-stock branch' });
      }
      if (!visibleAvailability.some((value) => /\bin stock\b/i.test(value))) {
        issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'affirmative visible in-stock evidence is missing' });
      }
    }
    // Direct public purchase form; no quote/account/member-only gate.
    const forms = findAll(mainScope, (element) => tagName(element) === 'form' && attr(element, 'data-cart-item-add') !== undefined);
    let validPurchaseForm = false;
    for (const form of forms) {
      const action = resolveHttpUrl(attr(form, 'action') ?? '', capture.finalUrl);
      const method = (attr(form, 'method') ?? '').toLowerCase();
      const hiddenAction = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'action')
        .map((input) => (attr(input, 'value') ?? '').trim());
      const productIdInput = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'product_id')
        .map((input) => (attr(input, 'value') ?? '').trim());
      const submit = findAll(form, (element) => attr(element, 'id') === 'form-action-addToCart')[0] ?? null;
      const submitLabel = submit
        ? collapseText(attr(submit, 'value') ?? textContent(submit))
        : '';
      if (
        action === 'https://www.beachaudio.com/cart.php' &&
        method === 'post' &&
        hiddenAction.includes('add') &&
        productIdInput.some((value) => /^[1-9]\d*$/.test(value)) &&
        /^add to cart$/i.test(submitLabel)
      ) {
        validPurchaseForm = true;
      }
    }
    if (!validPurchaseForm) {
      issues.push({ code: 'PURCHASE_PATH_MISSING', severity: 'row', locator: 'form[data-cart-item-add]', detail: 'direct Add to Cart purchase form is missing or replaced' });
    }
    const purchaseArea =
      findFirst(mainScope, (element) => hasClass(element, 'productView-options')) ?? mainScope;
    const purchaseText = collapsedVisibleText(purchaseArea);
    if (/\b(?:members?\s+only|member\s+price|log\s*in\s+to\s+(?:see|view)|sign\s*in\s+to\s+(?:see|view)|request\s+a\s+quote|add\s+to\s+quote|quote\s+required|account\s+required|approved\s+account|business\s+account|contract\s+price|subscription|installment|coupon\s+required|minimum\s+order|minimum\s+quantity|moq\b)\b/i.test(purchaseText)) {
      issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'dom:productView-options', detail: 'main purchase panel carries member/quote/account/subscription or quantity restriction' });
    }
  } else if (branch === 'out') {
    stock = 'out';
    if (bcInstock !== false || bcPurchasable !== false) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'OutOfStock Offer requires explicit BCData instock:false and purchasable:false' });
    }
    if (bcStock.kind === 'invalid') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'structured stock count is malformed' });
    } else if (bcStock.kind === 'integer' && bcStock.value !== 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'out-of-stock product has a positive structured count' });
    }
    for (const text of visibleStockTexts) {
      if (text === '') continue;
      if (!/^(?:0|[1-9]\d*)$/.test(text) || Number(text) !== 0) {
        issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:data-product-stock', detail: 'out-of-stock product displays a positive or malformed count' });
      }
    }
    if (visibleAvailability.length === 0 || !visibleAvailability.some((value) => /out of stock/i.test(value))) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'visible out-of-stock state is missing' });
    }
    if (visibleAvailability.some((value) => /\bin stock\b/i.test(value))) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'visible in-stock wording contradicts OutOfStock Offer' });
    }
    if (!offer || !offer.priceEmpty) {
      if (offer?.price) effectivePrice = offer.price;
    }
    if (bcPriceParsed.ok) {
      tax = 'excluded';
      if (effectivePrice && !sameUsdAmount(effectivePrice, bcPriceParsed.price.value)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.price.without_tax.value', detail: 'out branch structured prices disagree' });
      } else if (!effectivePrice) {
        effectivePrice = bcPriceParsed.price.value;
      }
    } else if (isRecord(bcAttrs['price']) && Object.hasOwn(bcAttrs['price'], 'without_tax')) {
      issues.push({ code: bcPriceParsed.code, severity: 'row', locator: bcPriceParsed.locator, detail: bcPriceParsed.detail });
    }
    for (const amount of visiblePriceAmounts) {
      if (effectivePrice && !sameUsdAmount(effectivePrice, amount)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'out branch visible price disagrees with structured amount' });
      }
    }
  } else if (branch === 'preorder') {
    stock = 'preorder';
    tax = 'excluded';
    if (bcInstock === true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'PreOrder Offer conflicts with instock:true state' });
    } else if (bcInstock !== false) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'BCData.product_attributes.instock', detail: 'explicit non-conflicting BCData preorder state required' });
    }
    if (bcStock.kind === 'integer' && bcStock.value !== 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'preorder product has a positive structured count' });
    } else if (bcStock.kind === 'invalid') {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.stock', detail: 'structured stock count is malformed' });
    }
    if (visibleAvailability.length === 0 || !visibleAvailability.some((value) => /\bpre-?order\b/i.test(value))) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'explicit visible pre-order state is missing' });
    }
    if (visibleAvailability.some((value) => /\bin stock\b|out of stock|back\s*order/i.test(value))) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:productView-info-value--availability', detail: 'visible availability contradicts preorder branch' });
    }
    if (!bcPriceParsed.ok) {
      issues.push({ code: bcPriceParsed.code, severity: 'row', locator: bcPriceParsed.locator, detail: bcPriceParsed.detail });
    } else {
      if (!sameUsdAmount(offer?.price ?? null, bcPriceParsed.price.value)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'BCData.product_attributes.price.without_tax.value', detail: 'preorder BCData price disagrees with Offer price' });
      }
      for (const amount of visiblePriceAmounts) {
        if (!sameUsdAmount(amount, bcPriceParsed.price.value)) {
          issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'preorder visible price disagrees with structured authorities' });
        }
      }
      effectivePrice = bcPriceParsed.price.value;
    }
    if (visiblePriceNodes.length === 0) {
      issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'dom:data-product-price-without-tax', detail: 'preorder without-tax visible price block is missing' });
    }
    if (!offer || offer.priceEmpty) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'jsonld:offers.price', detail: 'preorder advertised amount is missing' });
    }
  } else {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'availability is missing, backordered or unrecognized' });
  }

  if (issues.length > 0) return pageFromIssues(issues, null);
  if (!offer || title.length === 0 || (stock !== 'out' && !effectivePrice)) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: LOCATOR, detail: 'main product authorities could not be assembled' });
    return pageFromIssues(issues, null);
  }

  const observedHeaderMpn = headerMpnValues[0] ?? '';
  const observedJsonLdMpn = jsonLdMpnRaw ?? '';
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
      sku: route.productId,
      upc: bcUpc,
      headerMpn: observedHeaderMpn,
      jsonLdMpn: observedJsonLdMpn,
      specManufacturerPartNumber: specMpnRaw,
      availabilityRaw,
      conditionRaw,
      regionStatus: usContextOk ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED',
      priceBasis: 'bigcommerce_without_tax+jsonld_offer+visible_main',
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

export class BeachAudioAdapter implements Adapter {
  readonly key = ROUTE.sourceKey;
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    return runUsDecode(ROUTE, scope, capture, null, extractBeachAudio);
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    return runUsDecode(ROUTE, scope, capture, required, extractBeachAudio);
  }
}

export const BEACHAUDIO_ROUTE: UsProductRoute = ROUTE;
