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
  attr,
  collapseText,
  collapsedText,
  collapsedVisibleText,
  findFirst,
  findAll,
  hasClass,
  resolveHttpUrl,
  tagName,
} from '../us/html.js';
import { parseStructuredUsd, parseUsdDisplay, sameUsdAmount, type UsdAmount } from '../us/money.js';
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
  schemaTerm,
  type JsonRecord,
  type UsAvailability,
} from '../us/structured.js';
import { evaluatePriceValidUntil } from '../us/validity.js';

const ROUTE = US_PRODUCT_ROUTES.staples;
const EXPECTED_MPN_HYPHENATED = 'VCG50608DFXPB1-O';
const EXPECTED_MPN_STRUCTURED = 'VCG50608DFXPB1O';
const ALLOWED_MODEL_SPELLINGS = new Set([
  normalizeMpn(EXPECTED_MPN_HYPHENATED),
  normalizeMpn(EXPECTED_MPN_STRUCTURED),
]);
const LOCATOR = 'next:skuState.skuData.items[0]+jsonld:Product';

function finalParenthesizedSuffix(title: string): string | null {
  const match = /\(([^()]+)\)\s*$/.exec(title.normalize('NFKC'));
  return match?.[1] ? collapseText(match[1]) : null;
}

function boardTitleProblem(rawTitle: string): string | null {
  const title = collapseText(rawTitle);
  if (!title || title.length > 1024) return 'main title is missing or unbounded';
  if (!/\bpny\b/i.test(title)) return 'main title does not identify PNY';
  if (/\b(asus|msi|gigabyte|zotac|palit|evga|sapphire|xfx)\b/i.test(title)) {
    return 'main title names another board brand';
  }
  const models = [...title.matchAll(/\brtx\s*(\d{4})(?:\s*(ti))?\b/gi)].map((match) => ({
    number: match[1]!,
    ti: Boolean(match[2]),
  }));
  if (models.length === 0 || models.some((model) => model.number !== '5060' || model.ti)) {
    return 'main title does not identify non-Ti RTX 5060';
  }
  if (!/\boc\b/i.test(title)) return 'main title lacks OC variant token';
  if (!/\bdual\s+fan\b/i.test(title)) return 'main title lacks Dual Fan variant token';
  if (!/(?:pcie|pci\s+express)/i.test(title)) return 'main title lacks PCIe interface token';
  if (/(?:pcie|pci\s+express).*?(?:[34]\.0|gen\s*[34])/i.test(title) || /\b(?:pcie|pci\s+express)\s*[34]\.0\b/i.test(title)) {
    return 'main title contradicts PCIe 5.0';
  }
  const capacities = [...title.matchAll(/\b(\d{1,3})\s*gb\b/gi)].map((match) => match[1]!);
  if (capacities.length === 0 || capacities.some((value) => value !== '8')) {
    return 'main title does not identify 8 GB configuration';
  }
  const memory = [...title.matchAll(/\bgddr(\d+)\b/gi)].map((match) => match[1]!);
  if (memory.length === 0 || memory.some((value) => value !== '7')) {
    return 'main title does not identify GDDR7 memory';
  }
  if (/\b(used|refurbished|recertified|open[\s-]*box|pre[\s-]*owned|renewed|laptop|notebook|system|accessory|cooler)\b/i.test(title)) {
    return 'main title carries a contradictory condition or non-board class';
  }
  const suffix = finalParenthesizedSuffix(title);
  if (!suffix || normalizeMpn(suffix) !== normalizeMpn(EXPECTED_MPN_HYPHENATED)) {
    return 'main title is missing or contradicts the approved full model spelling suffix';
  }
  return null;
}

function checkAttributeRows(rows: unknown[], issues: Issue[], locator: string): void {
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const name = collapseText(String(raw['name'] ?? '')).toLowerCase();
    const value = collapseText(String(raw['value'] ?? ''));
    if (!name || !value) continue;
    const upper = value.toUpperCase();
    if (name === 'memory technology') {
      if (upper !== 'GDDR7') {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured memory technology contradicts GDDR7' });
      }
    } else if (name === 'video card memory') {
      if (upper.replace(/\s+/g, '') !== '8GB') {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured memory capacity contradicts 8 GB' });
      }
    } else if (name === 'series or collection') {
      if (!/RTX\s*5060/i.test(value) || /\bTI\b/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured series contradicts non-Ti RTX 5060' });
      }
    } else if (name === 'host interface') {
      const compact = upper.replace(/\s+/g, '');
      if (/(?:4\.0|3\.0|GEN4|GEN3)/.test(compact) || !/(?:5\.0|GEN5|PCIE5)/.test(compact)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured host interface contradicts PCIe 5.0' });
      }
    } else if (name === 'motherboard compatibility') {
      if (/(?:4\.0|3\.0|GEN\s*4|GEN\s*3)/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured motherboard compatibility contradicts PCIe Gen 5' });
      }
    } else if (name === 'graphics processor') {
      if (!/NVIDIA\s+GEFORCE/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured graphics processor contradicts NVIDIA GeForce' });
      }
    } else if (name === 'component form factor') {
      if (!/PLUG[\s-]*IN\s+CARD/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured form factor is not a desktop plug-in card' });
      }
    } else if (name === 'factory overclocked') {
      if (!/^yes$/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured Factory Overclocked field contradicts OC variant' });
      }
    } else if (name === 'chipset manufacturer') {
      if (!/^NVIDIA$/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured chipset manufacturer contradicts NVIDIA' });
      }
    } else if (name === 'gpu model' || name === 'model') {
      if (!/RTX\s*5060/i.test(value) || /\bTI\b/i.test(value)) {
        issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `${locator}:${name}`, detail: 'structured model contradicts non-Ti RTX 5060' });
      }
    }
  }
}

interface ParsedStaplesOffer {
  availability: UsAvailability;
  availabilityRaw: string;
  conditionRaw: string;
  currency: string;
  price: UsdAmount | null;
  priceEmpty: boolean;
  sellerName: string;
  url: string | null;
  materialKey: string;
}

function parseStaplesOffer(
  offer: JsonRecord,
  ctx: UsExtractionContext,
  issues: Issue[],
): ParsedStaplesOffer | null {
  if (Object.hasOwn(offer, '@type') && !isOfferType(offer['@type'])) {
    issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'structured offer is not an Offer' });
    return null;
  }
  const urlRaw = nonBlank(offer['url'], 2048);
  const urlResolved = urlRaw ? resolveHttpUrl(urlRaw, ctx.capture.finalUrl) : null;
  if (urlResolved !== ctx.route.url) {
    issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'jsonld:offers.url', detail: 'Staples Offer URL does not resolve to exact reviewed product route' });
  }
  const currencyRaw = typeof offer['priceCurrency'] === 'string' ? offer['priceCurrency'].normalize('NFKC').trim() : '';
  if (currencyRaw !== 'USD') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.priceCurrency', detail: 'explicit USD offer currency required' });
  }
  const rawPrice = offer['price'];
  let price: UsdAmount | null = null;
  let priceEmpty = false;
  if (rawPrice === undefined || rawPrice === null || (typeof rawPrice === 'string' && rawPrice.trim() === '')) {
    priceEmpty = true;
  } else {
    price = parseStructuredUsd(rawPrice);
    if (!price) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'jsonld:offers.price', detail: 'structured Offer price is malformed or nonpositive' });
    }
  }
  const conditionRaw = rawSchemaValue(offer['itemCondition']);
  const condition = mapUsCondition(offer['itemCondition']);
  if (condition !== 'new') {
    issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'jsonld:offers.itemCondition', detail: 'explicit NewCondition required for Staples' });
  }
  const availabilityRaw = rawSchemaValue(offer['availability']);
  const availability = mapUsAvailability(offer['availability'], { allowLimitedAvailability: true });
  if (availability === null) {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'InStock/LimitedAvailability/OutOfStock/PreOrder availability required' });
  }
  const seller = offer['seller'];
  const sellerName = isRecord(seller) ? nonBlank(seller['name'], 256) : nonBlank(seller, 256);
  if (!sellerName || sellerName.toLowerCase() !== 'staples') {
    issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.seller', detail: 'explicit direct seller Staples is missing or substituted' });
  }
  if (isRecord(seller) && seller['@type'] !== undefined) {
    const type = seller['@type'];
    const organization = type === 'Organization' || (Array.isArray(type) && type.includes('Organization'));
    if (!organization) {
      issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.seller.@type', detail: 'seller is not an Organization' });
    }
  }
  const validity = evaluatePriceValidUntil(offer['priceValidUntil'], ctx.capture, ctx.scope.timezone);
  if (validity === 'expired') {
    issues.push({ code: 'PRICE_EXPIRED', severity: 'row', locator: 'jsonld:offers.priceValidUntil', detail: 'explicit offer validity expired relative to capture civil date' });
  } else if (validity === 'invalid') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.priceValidUntil', detail: 'explicit offer validity is malformed' });
  }
  return {
    availability: availability ?? 'unknown',
    availabilityRaw,
    conditionRaw,
    currency: currencyRaw,
    price,
    priceEmpty,
    sellerName: sellerName ?? '',
    url: urlResolved,
    materialKey: JSON.stringify([
      urlResolved,
      currencyRaw,
      price?.minor ?? (priceEmpty ? 'empty' : 'invalid'),
      condition,
      availability,
      sellerName,
      typeof offer['priceValidUntil'] === 'string' ? offer['priceValidUntil'].trim() : null,
    ]),
  };
}

function parseUsdNumberOrNull(value: unknown): { present: boolean; amount: UsdAmount | null } {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return { present: false, amount: null };
  }
  return { present: true, amount: parseStructuredUsd(value) };
}

function isOne(value: unknown): boolean {
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') return /^(?:1|1\.0+)$/.test(value.trim());
  return false;
}

function locationScopedMarker(recordValue: JsonRecord): boolean {
  for (const key of ['storeId', 'selectedStoreId', 'storeNumber', 'selectedStoreNumber', 'locationId', 'selectedLocationId', 'assignedStoreId']) {
    const value = recordValue[key];
    if (typeof value === 'string' && value.trim().length > 0) return true;
    if (typeof value === 'number' && Number.isFinite(value)) return true;
  }
  for (const key of ['zipScoped', 'locationKeyed', 'locationOnly', 'selectedStoreOnly', 'storeOnly', 'pickupOnly', 'locationDependent']) {
    if (recordValue[key] === true) return true;
  }
  return false;
}

function extractStaples(ctx: UsExtractionContext): Page {
  const issues: Issue[] = [];
  const { inert, document, route, capture, scope } = ctx;

  // US storefront context: en-US page context and Staples store branding.
  const html = findFirst(document, (element) => tagName(element) === 'html');
  const lang = html ? collapseText(attr(html, 'lang') ?? '').toLowerCase() : '';
  const titleEl = findFirst(document, (element) => tagName(element) === 'title');
  const docTitle = titleEl ? collapsedText(titleEl) : '';
  const contentLanguageMeta = findAll(document, (element) => tagName(element) === 'meta')
    .filter((meta) => (attr(meta, 'name') ?? '').toLowerCase() === 'content-language')
    .map((meta) => collapseText(attr(meta, 'content') ?? '').toLowerCase());
  const contextChecksPass =
    lang === 'en-us' &&
    /staples/i.test(docTitle) &&
    (contentLanguageMeta.length === 0 || contentLanguageMeta.every((value) => value === 'en-us'));
  if (!contextChecksPass) {
    issues.push({
      code: 'REGION_EVIDENCE_UNVERIFIED',
      severity: 'scope',
      locator: 'html[lang]+title',
      detail: 'reviewed Staples en-US US storefront context is missing or contradicted',
    });
  }

  // JSON-LD Product/Offer authority.
  const ldRoots = parseJsonLdScripts(inert, issues);
  const allProducts = collectJsonLdProducts(ldRoots);
  const mainProducts = allProducts.filter((product) => {
    const sku = product['sku'];
    const skuMatch =
      (typeof sku === 'string' && sku.trim() === route.productId) ||
      (typeof sku === 'number' && Number.isSafeInteger(sku) && String(sku) === route.productId);
    const rawOffers = flattenOffers(product['offers']).offers;
    const offerUrlMatch = rawOffers.some((offer) => {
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
    issues.push({ code: 'NO_PRODUCT_JSONLD', severity: 'scope', locator: 'jsonld:Product', detail: 'no Product JSON-LD bound to reviewed Staples route' });
  }

  const productMaterialKeys = new Set<string>();
  const parsedOffers: ParsedStaplesOffer[] = [];
  let jsonLdName = '';
  let jsonLdMpnRaw = '';
  for (const product of mainProducts) {
    const sku = product['sku'];
    const skuValid =
      (typeof sku === 'string' && sku.trim() === route.productId) ||
      (typeof sku === 'number' && Number.isSafeInteger(sku) && String(sku) === route.productId);
    if (!skuValid) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'jsonld:Product.sku', detail: 'JSON-LD Product SKU differs from reviewed product ID' });
    }
    const name = nonBlank(product['name'], 1024);
    if (!name) {
      issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'jsonld:Product.name', detail: 'JSON-LD Product name is missing' });
    } else {
      jsonLdName = collapseText(name);
      const problem = boardTitleProblem(name);
      if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'jsonld:Product.name', detail: problem });
    }
    const brandValue = product['brand'];
    const brandName = isRecord(brandValue) ? nonBlank(brandValue['name'], 128) : nonBlank(brandValue, 128);
    if (!brandName || brandName.toUpperCase() !== 'PNY') {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'jsonld:Product.brand', detail: 'JSON-LD brand does not match PNY' });
    }
    const mpn = nonBlank(product['mpn'], 256);
    if (!mpn) {
      issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'jsonld:Product.mpn', detail: 'JSON-LD Product mpn is missing' });
    } else if (!ALLOWED_MODEL_SPELLINGS.has(normalizeMpn(mpn))) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'jsonld:Product.mpn', detail: 'JSON-LD Product mpn is not one of the two approved local spellings' });
    } else {
      jsonLdMpnRaw = collapseText(mpn);
    }
    checkAttributeRows(Array.isArray(product['additionalProperty']) ? product['additionalProperty'] : [], issues, 'jsonld:Product.additionalProperty');
    const offerInfo = flattenOffers(product['offers']);
    if (offerInfo.unsupported) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'unsupported aggregate/non-Offer JSON-LD offer object' });
    }
    if (offerInfo.offers.length === 0) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'Staples Product Offer is missing' });
    }
    for (const offer of offerInfo.offers) {
      const parsed = parseStaplesOffer(offer, ctx, issues);
      if (parsed) parsedOffers.push(parsed);
    }
    productMaterialKeys.add(JSON.stringify([sku, name, brandName, mpn ? normalizeMpn(mpn) : null]));
  }
  if (productMaterialKeys.size > 1) {
    issues.push({ code: 'AMBIGUOUS_MAIN_AUTHORITY', severity: 'scope', locator: 'jsonld:Product', detail: 'multiple main Product JSON-LD authorities disagree' });
  }
  if (parsedOffers.length > 1 && new Set(parsedOffers.map((offer) => offer.materialKey)).size > 1) {
    issues.push({ code: 'AMBIGUOUS_OFFER', severity: 'scope', locator: 'jsonld:Product.offers', detail: 'multiple main Offer authorities disagree' });
  }
  const offer = parsedOffers[0] ?? null;

  // __NEXT_DATA__ product state.
  const nextScripts = inert.scripts.filter((script) => script.id === '__NEXT_DATA__');
  if (nextScripts.length !== 1) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script#__NEXT_DATA__', detail: 'single __NEXT_DATA__ script is missing or duplicated' });
    return pageFromIssues(issues, null);
  }
  const nextScript = nextScripts[0]!;
  const nextEssence = (nextScript.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (nextScript.hasSrc || !nextScript.hasStartTag || !nextScript.hasEndTag || nextEssence !== 'application/json') {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script#__NEXT_DATA__', detail: '__NEXT_DATA__ is external, incomplete, or not application/json' });
    return pageFromIssues(issues, null);
  }
  if (nextScript.text.trim().length === 0 || nextScript.text.length > 4_500_000) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script#__NEXT_DATA__', detail: '__NEXT_DATA__ is empty or exceeds bounded size' });
    return pageFromIssues(issues, null);
  }
  let nextParsed: unknown;
  try {
    nextParsed = JSON.parse(nextScript.text);
  } catch {
    issues.push({ code: 'NEXT_DATA_PARSE_ERROR', severity: 'scope', locator: 'script#__NEXT_DATA__', detail: '__NEXT_DATA__ is not valid JSON' });
    return pageFromIssues(issues, null);
  }
  const nextRoot = isRecord(nextParsed) ? nextParsed : null;
  const props = nextRoot ? (isRecord(nextRoot['props']) ? nextRoot['props'] : null) : null;
  const initialState = props ? (isRecord(props['initialStateOrStore']) ? props['initialStateOrStore'] : null) : null;
  const skuState = initialState ? (isRecord(initialState['skuState']) ? initialState['skuState'] : null) : null;
  const skuData = skuState ? (isRecord(skuState['skuData']) ? skuState['skuData'] : null) : null;
  const items = skuData && Array.isArray(skuData['items']) ? skuData['items'] : null;
  if (!skuState || !skuData || !items || items.length !== 1 || !isRecord(items[0])) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'props.initialStateOrStore.skuState.skuData.items[0]', detail: 'reviewed single Staples item state is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const item = items[0] as JsonRecord;
  const product = isRecord(item['product']) ? item['product'] : null;
  const priceObj = isRecord(item['price']) ? item['price'] : null;
  const inventory = isRecord(item['inventory']) ? item['inventory'] : null;
  const activeProduct = isRecord(skuState['activeProduct']) ? skuState['activeProduct'] : null;
  if (!product || !priceObj || !inventory || !activeProduct) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'slugState', detail: 'main product, price, inventory or activeProduct state is missing' });
    return pageFromIssues(issues, null);
  }

  // Main SKU/ID binding across state branches.
  if (skuData['itemId'] !== undefined && skuData['itemId'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'skuData.itemId', detail: 'skuData itemId differs from reviewed product ID' });
  }
  if (item['itemID'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'items[0].itemID', detail: 'itemID differs from reviewed product ID' });
  }
  if (item['resolvedItemId'] !== undefined && item['resolvedItemId'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'items[0].resolvedItemId', detail: 'resolvedItemId differs from reviewed product ID' });
  }
  if (product['partNumber'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'product.partNumber', detail: 'product partNumber differs from reviewed product ID' });
  }
  if (typeof product['productURL'] === 'string' && product['productURL'].trim()) {
    const resolvedProductUrl = resolveHttpUrl(product['productURL'], `${route.origin}/`);
    if (resolvedProductUrl !== route.url) {
      issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'product.productURL', detail: 'productURL does not resolve to exact reviewed product route' });
    }
  }
  const productName = nonBlank(product['name'], 1024);
  const title = productName ? collapseText(productName) : '';
  if (!title) {
    issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'product.name', detail: 'state product name is missing' });
  } else {
    const problem = boardTitleProblem(title);
    if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'product.name', detail: problem });
    void jsonLdName;
  }
  const structuredModelRaw = nonBlank(product['manufacturerPartNumber'], 256);
  const activeModelRaw = nonBlank(activeProduct['model'], 256);
  if (!structuredModelRaw) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'product.manufacturerPartNumber', detail: 'structured manufacturerPartNumber is missing' });
  } else if (!ALLOWED_MODEL_SPELLINGS.has(normalizeMpn(structuredModelRaw))) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'product.manufacturerPartNumber', detail: 'structured manufacturerPartNumber is not an approved local spelling' });
  }
  if (!activeModelRaw) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'activeProduct.model', detail: 'activeProduct model is missing' });
  } else if (!ALLOWED_MODEL_SPELLINGS.has(normalizeMpn(activeModelRaw))) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'activeProduct.model', detail: 'activeProduct model is not an approved local spelling' });
  }
  const brandName = nonBlank(product['brandName'], 128);
  if (!brandName || brandName.toUpperCase() !== 'PNY') {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'product.brandName', detail: 'product brand does not match PNY' });
  }
  const manufacturerName = nonBlank(product['manufacturerName'], 128);
  if (manufacturerName && manufacturerName.toUpperCase() !== 'PNY') {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'product.manufacturerName', detail: 'manufacturerName contradicts PNY' });
  }
  checkAttributeRows(Array.isArray(product['productAttributes']) ? product['productAttributes'] : [], issues, 'product.productAttributes');

  // Active product offer state: one-time public single-unit purchase.
  if (activeProduct['itemId'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'activeProduct.itemId', detail: 'activeProduct.itemId differs from reviewed product ID' });
  }
  if (activeProduct['purchaseOption'] !== 'ONE_TIME_PURCHASE') {
    issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'activeProduct.purchaseOption', detail: 'active product is not ONE_TIME_PURCHASE' });
  }
  if (!isOne(activeProduct['unitsNum'])) {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'activeProduct.unitsNum', detail: 'active product unitsNum is not one' });
  }
  if (activeProduct['units'] !== undefined && collapseText(String(activeProduct['units'])).toLowerCase() !== 'each') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'activeProduct.units', detail: 'active product unit of measure is not Each' });
  }
  const activeName = nonBlank(activeProduct['name'], 1024);
  if (activeName && collapseText(activeName) !== title) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'activeProduct.name', detail: 'activeProduct name disagrees with main product title' });
  }
  if (activeProduct['brandName'] !== undefined && collapseText(String(activeProduct['brandName'])).toUpperCase() !== 'PNY') {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'activeProduct.brandName', detail: 'activeProduct brand contradicts PNY' });
  }
  const activePriceDisplay = typeof activeProduct['price'] === 'string' ? parseUsdDisplay(activeProduct['price']) : null;
  if (!activePriceDisplay) {
    issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'activeProduct.price', detail: 'activeProduct public price is missing or malformed' });
  }
  const activePriceValue = parseStructuredUsd(activeProduct['priceValue']);
  if (!activePriceValue) {
    issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'activeProduct.priceValue', detail: 'activeProduct priceValue is missing or malformed' });
  }
  if (activePriceDisplay && activePriceValue && !sameUsdAmount(activePriceDisplay, activePriceValue)) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'activeProduct.price', detail: 'activeProduct displayed and structured prices disagree' });
  }

  // Product-level flags and permissions.
  const flags = isRecord(product['flags']) ? product['flags'] : null;
  if (!flags) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'row', locator: 'product.flags', detail: 'product-level flags are missing' });
  }
  const flagNames = ['manualOutOfStock', 'backOrder', 'preOrder', 'comingSoon', 'inStoreOnlyProduct', 'seePriceInCart'] as const;
  const flagValue = (name: (typeof flagNames)[number]): boolean | null => {
    if (!flags) return null;
    const value = flags[name];
    return typeof value === 'boolean' ? value : null;
  };
  if (product['skuRestrictedByTier'] === true) {
    issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'product.skuRestrictedByTier', detail: 'tier-restricted product price is not a public regular offer' });
  } else if (product['skuRestrictedByTier'] !== undefined && typeof product['skuRestrictedByTier'] !== 'boolean') {
    issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'product.skuRestrictedByTier', detail: 'skuRestrictedByTier is malformed' });
  }
  const permissions = isRecord(item['permissions']) ? item['permissions'] : null;
  if (permissions && permissions['is3PP'] === true) {
    issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'items[0].permissions.is3PP', detail: 'third-party marketplace item is not direct Staples' });
  }

  // Price state: product-level distinct ordinary unit price plus location-separated logistics.
  if (priceObj['currency'] !== 'USD') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'items[0].price.currency', detail: 'explicit USD price currency required' });
  }
  if (priceObj['channelId'] !== 'WEB') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'items[0].price.channelId', detail: 'product offer is not the WEB online channel' });
  }
  if (locationScopedMarker(priceObj) || locationScopedMarker(activeProduct)) {
    issues.push({ code: 'LOCATION_SCOPED_PRICE', severity: 'row', locator: 'items[0].price', detail: 'location/store/ZIP-keyed current price markers are present' });
  }
  const priceItems = Array.isArray(priceObj['item']) ? priceObj['item'] : null;
  if (!priceItems || priceItems.length !== 1 || !isRecord(priceItems[0])) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'items[0].price.item', detail: 'single product price item is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const priceItem = priceItems[0] as JsonRecord;
  if (priceItem['partNumber'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'price.item[0].partNumber', detail: 'price item partNumber differs from reviewed product ID' });
  }
  if (priceItem['unitOfMeasure'] !== undefined && collapseText(String(priceItem['unitOfMeasure'])).toLowerCase() !== 'each') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'price.item[0].unitOfMeasure', detail: 'price unit of measure is not Each' });
  }
  const priceData = isRecord(priceItem['data']) ? priceItem['data'] : null;
  if (!priceData || priceData['itemId'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'price.item[0].data.itemId', detail: 'price item data itemId differs from reviewed product ID' });
  }
  if (priceData && priceData['quantity'] !== undefined && !isOne(priceData['quantity'])) {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'price.item[0].data.quantity', detail: 'price info is not for a single unit' });
  }
  const priceInfos = priceData && Array.isArray(priceData['priceInfo']) ? priceData['priceInfo'] : null;
  if (!priceInfos || priceInfos.length !== 1 || !isRecord(priceInfos[0])) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'row', locator: 'price.item[0].data.priceInfo', detail: 'single current priceInfo entry is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const priceInfo = priceInfos[0] as JsonRecord;
  if (priceInfo['purchaseOptionType'] !== 'ONE_TIME_PURCHASE') {
    issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'price.item[0].data.priceInfo.purchaseOptionType', detail: 'priceInfo is not ONE_TIME_PURCHASE' });
  }
  if (priceInfo['priceType'] !== 'NOW') {
    issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'price.item[0].data.priceInfo.priceType', detail: 'priceInfo is not the NOW price' });
  }
  const finalPrice = parseStructuredUsd(priceInfo['finalPrice']);
  if (!finalPrice) {
    issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.item[0].data.priceInfo.finalPrice', detail: 'current finalPrice is missing or malformed' });
  }
  if (finalPrice) {
    for (const [field, value] of [
      ['finalPricePerUnit', priceInfo['finalPricePerUnit']],
      ['finalPriceAfterRebate', priceInfo['finalPriceAfterRebate']],
    ] as const) {
      if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) continue;
      const parsed = parseStructuredUsd(value);
      if (!parsed) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: `price.item[0].data.priceInfo.${field}`, detail: `replicated ${field} is malformed` });
      } else if (parsed.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: `price.item[0].data.priceInfo.${field}`, detail: `replicated ${field} disagrees with current finalPrice` });
      }
    }
    if (priceItem['finalPrice'] !== undefined && priceItem['finalPrice'] !== null) {
      const parsed = parseStructuredUsd(priceItem['finalPrice']);
      if (!parsed) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.item[0].finalPrice', detail: 'replicated item finalPrice is malformed' });
      } else if (parsed.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'price.item[0].finalPrice', detail: 'replicated item finalPrice disagrees with current finalPrice' });
      }
    }
    if (typeof priceItem['finalPriceText'] === 'string') {
      const parsed = parseUsdDisplay(priceItem['finalPriceText']);
      if (!parsed || parsed.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'price.item[0].finalPriceText', detail: 'replicated item finalPriceText disagrees with current finalPrice' });
      }
    }
    if (priceItem['listPrice'] !== undefined && priceItem['listPrice'] !== null) {
      if (!parseStructuredUsd(priceItem['listPrice'])) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'price.item[0].listPrice', detail: 'listPrice is malformed' });
      }
    }
  }

  // Inventory / fulfillment: online delivery separated from default location/pickup logistics.
  const inventoryItems = Array.isArray(inventory['items']) ? inventory['items'] : null;
  if (!inventoryItems || inventoryItems.length !== 1 || !isRecord(inventoryItems[0])) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'items[0].inventory.items', detail: 'single main inventory item is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const invItem = inventoryItems[0] as JsonRecord;
  if (invItem['itemId'] !== route.productId) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'inventory.items[0].itemId', detail: 'inventory itemId differs from reviewed product ID' });
  }
  if (locationScopedMarker(invItem)) {
    issues.push({ code: 'LOCATION_SCOPED_STOCK', severity: 'row', locator: 'inventory.items[0]', detail: 'inventory item carries a store/ZIP-scoped stock marker' });
  }
  if (typeof invItem['productIsOutOfStock'] !== 'boolean') {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'inventory.items[0].productIsOutOfStock', detail: 'product-level productIsOutOfStock boolean required' });
  }
  const productIsOutOfStock = typeof invItem['productIsOutOfStock'] === 'boolean' ? invItem['productIsOutOfStock'] : null;
  const deliveryOptions: Array<{ available: boolean; fulfillmentCenter: boolean; reason: string }> = [];
  const considerDeliveryOption = (option: unknown, label: string): void => {
    if (!isRecord(option)) return;
    const onBackOrder = option['onBackOrder'];
    const quantity = parseStructuredInteger(option['totalAvailableQty']);
    const locations = isRecord(option['locations']) ? option['locations'] : null;
    const locationValues = locations ? Object.values(locations).filter((entry): entry is JsonRecord => isRecord(entry)) : [];
    const fulfillmentCenter = locationValues.some(
      (entry) => collapseText(String(entry['locationType'] ?? '')).toUpperCase() === 'FC',
    );
    const locationOnlyStore =
      locationValues.length > 0 &&
      locationValues.every((entry) => collapseText(String(entry['locationType'] ?? '')).toUpperCase() !== 'FC');
    const available =
      onBackOrder !== true &&
      quantity !== null &&
      quantity > 0 &&
      !locationOnlyStore &&
      (locations === null || fulfillmentCenter);
    deliveryOptions.push({
      available,
      fulfillmentCenter,
      reason: label,
    });
  };
  if (isRecord(invItem['delivery'])) considerDeliveryOption(invItem['delivery'], 'delivery');
  if (Array.isArray(invItem['fulfillmentOptions'])) {
    for (const option of invItem['fulfillmentOptions']) {
      if (isRecord(option) && collapseText(String(option['fulfillmentMethod'] ?? '')).toUpperCase() === 'DELIVERY') {
        considerDeliveryOption(option, 'fulfillmentOptions');
      }
    }
  }
  if (invItem['STDShippingAvailable'] !== undefined && typeof invItem['STDShippingAvailable'] !== 'boolean') {
    issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0].STDShippingAvailable', detail: 'STDShippingAvailable must be boolean when supplied' });
  }
  const standardShippingDisallowed = invItem['STDShippingAvailable'] === false;
  const deliveryAvailable = deliveryOptions.some((option) => option.available) && !standardShippingDisallowed;

  // Visible current price witnesses, collected once for the logical main product only.
  const stickyPrices = findAll(document, (element) => hasClass(element, 'sticky-CTA-UX2__prod_price'));
  const witnessPrices: UsdAmount[] = [];
  for (const node of stickyPrices) {
    const parsed = parseUsdDisplay(collapsedText(node));
    if (!parsed) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'dom:sticky-CTA-UX2__prod_price', detail: 'sticky current price is malformed' });
    } else {
      witnessPrices.push(parsed);
    }
  }
  const finalPriceContainers = findAll(document, (element) => hasClass(element, 'price-info__final_price_container'));
  for (const node of finalPriceContainers) {
    const text = collapsedText(node).replace(/^Final price is\s+/i, '');
    const parsed = parseUsdDisplay(text);
    if (!parsed) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'dom:price-info__final_price_container', detail: 'replicated main price text is malformed' });
    } else {
      witnessPrices.push(parsed);
    }
  }
  if (new Set(witnessPrices.map((amount) => amount.minor)).size > 1) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:current-price-witnesses', detail: 'replicated visible main price witnesses disagree' });
  }
  if (offer?.price && finalPrice && offer.price.minor !== finalPrice.minor) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'jsonld:offers.price', detail: 'Offer price disagrees with priceInfo finalPrice' });
  }
  if (finalPrice && activePriceDisplay && finalPrice.minor !== activePriceDisplay.minor) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'activeProduct.price', detail: 'activeProduct price disagrees with priceInfo finalPrice' });
  }
  if (finalPrice && activePriceValue && finalPrice.minor !== activePriceValue.minor) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'activeProduct.priceValue', detail: 'activeProduct priceValue disagrees with priceInfo finalPrice' });
  }
  for (const amount of witnessPrices) {
    if (finalPrice && amount.minor !== finalPrice.minor) {
      issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:current-price-witnesses', detail: 'visible main price disagrees with structured current price' });
    }
  }

  // Branch checks.
  const branch = offer?.availability ?? 'unknown';
  let effectivePrice: UsdAmount | null = finalPrice;
  let stock: 'in_stock' | 'out' | 'preorder' | 'unknown' = 'unknown';
  const availabilityRaw = offer?.availabilityRaw ?? '';
  if (branch === 'in_stock') {
    stock = 'in_stock';
    if (flags) {
      for (const name of flagNames) {
        const value = flagValue(name);
        if (value !== false) {
          if (name === 'seePriceInCart' || name === 'inStoreOnlyProduct') {
            issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: `product.flags.${name}`, detail: `${name} is not an ordinary public online regular price` });
          } else {
            issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: `product.flags.${name}`, detail: `${name} contradicts positive in-stock branch` });
          }
        }
      }
      for (const name of ['addOnSku', 'isService', 'isESD'] as const) {
        if (flags[name] === true) {
          issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: `product.flags.${name}`, detail: `product flag ${name} excludes an ordinary standalone board` });
        }
      }
    }
    if (productIsOutOfStock !== false) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0].productIsOutOfStock', detail: 'positive availability requires productIsOutOfStock:false' });
    }
    if (!deliveryAvailable) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0].delivery', detail: 'positive availability requires an immediate product-level delivery fulfillment branch' });
    }
    if (invItem['onBackOrder'] === true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0]', detail: 'item-level onBackOrder conflicts with positive availability' });
    }
    if (!offer?.price) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'jsonld:offers.price', detail: 'Staples Offer price is missing' });
    }
    if (stickyPrices.length === 0) {
      issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'dom:sticky-CTA-UX2__prod_price', detail: 'main sticky current price witness is missing' });
    }
    // Visible online delivery option; pickup-only never qualifies.
    const purchaseOptionLabels = findAll(document, (element) => hasClass(element, 'purchasing-option-pickers__purchasing_option_text'));
    const deliveryLabels = purchaseOptionLabels.filter((element) => {
      const label = attr(element, 'data-label') ?? '';
      const text = collapsedText(element);
      return /^delivered\b/i.test(label) || /^delivered\b/i.test(text);
    });
    if (deliveryLabels.length === 0) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:purchasing-option-pickers', detail: 'purchase UI lacks an online delivery option' });
    }
    if (purchaseOptionLabels.length > 0 && deliveryLabels.length === 0) {
      issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'dom:purchasing-option-pickers', detail: 'purchase UI offers pickup only without online delivery' });
    }
  } else if (branch === 'out') {
    stock = 'out';
    if (productIsOutOfStock !== true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0].productIsOutOfStock', detail: 'OutOfStock Offer requires productIsOutOfStock:true' });
    }
    if (deliveryAvailable) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'inventory.items[0].delivery', detail: 'affirmative delivery availability conflicts with OutOfStock branch' });
    }
    if (flags) {
      for (const name of ['preOrder', 'backOrder', 'comingSoon'] as const) {
        if (flags[name] === true) {
          issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: `product.flags.${name}`, detail: `${name} conflicts with explicit out-of-stock branch` });
        }
      }
    }
    if (offer?.priceEmpty) effectivePrice = null;
  } else if (branch === 'preorder') {
    stock = 'preorder';
    if (!flags || flags['preOrder'] !== true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'product.flags.preOrder', detail: 'explicit preorder availability requires product.flags.preOrder:true' });
    }
    if (flags && (flags['manualOutOfStock'] === true || flags['backOrder'] === true || flags['comingSoon'] === true)) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'product.flags', detail: 'preorder flags conflict with out/backorder/comingSoon flags' });
    }
    if (offer?.priceEmpty) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'jsonld:offers.price', detail: 'preorder advertised amount is missing' });
    }
  } else {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'availability is missing, backordered or unrecognized' });
  }

  if (issues.length > 0) return pageFromIssues(issues, null);
  if (title.length === 0 || (stock !== 'out' && !effectivePrice)) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: LOCATOR, detail: 'main product authorities could not be assembled' });
    return pageFromIssues(issues, null);
  }
  const structuredModel = structuredModelRaw ?? '';
  const activeModel = activeModelRaw ?? '';
  const displayedModel = finalParenthesizedSuffix(title) ?? '';
  const row = {
    itemKey: route.productId,
    listingKey: route.listingKey,
    sellerKey: route.sellerKey,
    sellerName: route.sellerName,
    url: route.url,
    title,
    brand: 'PNY',
    mpn: route.mpn,
    attrs: {
      productId: route.productId,
      sku: route.productId,
      structuredModel,
      jsonLdMpn: jsonLdMpnRaw,
      activeProductModel: activeModel,
      displayModel: displayedModel,
      availabilityRaw,
      conditionRaw: offer?.conditionRaw ?? '',
      regionStatus: contextChecksPass ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED',
      priceBasis: 'activeProduct+priceInfo.finalPrice+jsonld_offer+visible_sticky',
      taxBasis: 'unknown',
      locator: LOCATOR,
    },
    condition: 'new' as const,
    terms: 'regular' as const,
    tax: 'unknown' as const,
    stock,
    price: effectivePrice?.decimal ?? null,
    currency: 'USD',
    shipping: null,
    regionEvidence: 'US-online',
    locator: LOCATOR,
  };
  return pageFromIssues([], row);
}

function parseStructuredInteger(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export class StaplesAdapter implements Adapter {
  readonly key = ROUTE.sourceKey;
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    return runUsDecode(ROUTE, scope, capture, null, extractStaples);
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    return runUsDecode(ROUTE, scope, capture, required, extractStaples);
  }
}

export const STAPLES_ROUTE: UsProductRoute = ROUTE;
