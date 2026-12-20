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
  closest,
  collapseText,
  collapsedText,
  collapsedVisibleText,
  findFirst,
  findAll,
  hasClass,
  parseFragmentText,
  resolveHttpUrl,
  tagName,
  type DomElement,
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
  type JsonRecord,
  type UsAvailability,
} from '../us/structured.js';
import { evaluatePriceValidUntil } from '../us/validity.js';

const ROUTE = US_PRODUCT_ROUTES['asus-eshop-us'];
const EXPECTED_SALES_MODEL = 'PRIME-RTX5060-O8G';
const EXPECTED_PART_NUMBER = '90YV0N10-MVAA00';
const ALLOWED_JSONLD_MPNS = new Set([
  normalizeMpn(EXPECTED_SALES_MODEL),
  normalizeMpn(EXPECTED_PART_NUMBER),
]);
const LOCATOR = 'magento:product_addtocart_form+x-magento-init:product/view/provider+jsonld:Product';

function boardTitleProblem(rawTitle: string): string | null {
  const title = collapseText(rawTitle);
  if (!title || title.length > 512) return 'main title is missing or unbounded';
  if (!/\basus\b/i.test(title)) return 'main title does not identify ASUS';
  if (/\b(msi|pny|gigabyte|zotac|palit|evga|sapphire|xfx)\b/i.test(title)) {
    return 'main title names another board brand';
  }
  if (!/\bprime\b/i.test(title)) return 'main title does not identify PRIME model';
  if (/\b(tuf|dual|rog|strix|proart)\b/i.test(title)) return 'main title names a different ASUS model line';
  const models = [...title.matchAll(/\brtx(?:™|®|tm|\(tm\))?\s*(\d{4})(?:\s*(ti))?\b/gi)].map((match) => ({
    number: match[1]!,
    ti: Boolean(match[2]),
  }));
  if (models.length === 0 || models.some((model) => model.number !== '5060' || model.ti)) {
    return 'main title does not identify non-Ti RTX 5060';
  }
  const capacities = [...title.matchAll(/\b(\d{1,3})\s*GB\b/gi)].map((match) => match[1]!);
  if (capacities.length === 0 || capacities.some((value) => value !== '8')) {
    return 'main title does not identify 8 GB configuration';
  }
  const memory = [...title.matchAll(/\bgddr(\d+)\b/gi)].map((match) => match[1]!);
  if (memory.length === 0 || memory.some((value) => value !== '7')) {
    return 'main title does not identify GDDR7 memory';
  }
  if (!/\boc\b/i.test(title)) return 'main title lacks OC variant token';
  if (/(?:pcie|pci express).*?(?:[34]\.0|gen\s*[34])/i.test(title) || /\b(?:pcie|pci express)\s*[34]\.0\b/i.test(title)) {
    return 'main title contradicts reviewed PCIe generation';
  }
  if (/\b(used|refurbished|recertified|open[\s-]*box|pre[\s-]*owned|renewed|outlet|laptop|notebook|system|accessory|cooler)\b/i.test(title)) {
    return 'main title carries a contradictory condition or non-board class';
  }
  return null;
}

function readMagentoInits(inert: UsExtractionContext['inert'], issues: Issue[]): JsonRecord[] {
  const roots: JsonRecord[] = [];
  for (const script of inert.scripts) {
    const essence = (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase();
    if (essence !== 'text/x-magento-init' && essence !== 'application/x-magento-init') continue;
    if (script.hasSrc || !script.hasStartTag || !script.hasEndTag) {
      issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script[x-magento-init]', detail: 'Magento init script is external or incomplete' });
      continue;
    }
    if (script.text.trim().length === 0) continue;
    if (script.text.length > 1_000_000) {
      issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script[x-magento-init]', detail: 'Magento init script exceeds bounded size' });
      continue;
    }
    try {
      const parsed = JSON.parse(script.text) as unknown;
      if (isRecord(parsed)) roots.push(parsed);
    } catch {
      issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'script[x-magento-init]', detail: 'Magento init script is not valid JSON' });
    }
  }
  return roots;
}

interface ProviderFacts {
  isAvailable: boolean | null;
  finalPrice: UsdAmount | null;
  formatted: UsdAmount | null;
  currency: string;
  addToCartUrl: string | null;
  materialKey: string;
}

function parseProviderItem(
  item: JsonRecord,
  currency: string,
  route: UsProductRoute,
  issues: Issue[],
): ProviderFacts {
  const isAvailable = typeof item['is_available'] === 'boolean' ? item['is_available'] : null;
  if (isAvailable === null) {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'x-magento-init:provider.items.is_available', detail: 'product-bound is_available boolean is missing' });
  }
  const priceInfo = isRecord(item['price_info']) ? item['price_info'] : null;
  if (!priceInfo) {
    issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'x-magento-init:provider.price_info', detail: 'product-bound Magento price_info is missing' });
  }
  const finalPrice = priceInfo ? parseStructuredUsd(priceInfo['final_price']) : null;
  if (priceInfo && !finalPrice) {
    issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.price_info.final_price', detail: 'Magento final_price is missing or malformed' });
  }
  let formatted: UsdAmount | null = null;
  if (priceInfo) {
    const formattedPrices = isRecord(priceInfo['formatted_prices']) ? priceInfo['formatted_prices'] : null;
    const rawFormatted = formattedPrices?.['final_price'];
    if (typeof rawFormatted === 'string') {
      const text = parseFragmentText(rawFormatted);
      formatted = parseUsdDisplay(text);
      if (!formatted) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.formatted_prices.final_price', detail: 'formatted final_price is missing or malformed' });
      } else if (finalPrice && !sameUsdAmount(finalPrice, formatted)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'x-magento-init:provider.formatted_prices.final_price', detail: 'formatted final_price disagrees with numeric final_price' });
      }
    } else {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.formatted_prices.final_price', detail: 'formatted final_price is missing' });
    }
    if (formattedPrices) {
      for (const field of ['minimal_price', 'max_price'] as const) {
        const rawField = formattedPrices[field];
        if (rawField === undefined || rawField === null) continue;
        const fieldText = typeof rawField === 'string' ? parseFragmentText(rawField) : '';
        const fieldAmount = parseUsdDisplay(fieldText);
        if (!fieldAmount) {
          issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: `x-magento-init:provider.formatted_prices.${field}`, detail: `formatted ${field} is malformed` });
        } else if (finalPrice && !sameUsdAmount(finalPrice, fieldAmount)) {
          issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: `x-magento-init:provider.formatted_prices.${field}`, detail: `fixed exact-model page presents a lower/ambiguous formatted ${field}` });
        }
      }
    }
    for (const field of ['minimal_price', 'max_price'] as const) {
      const value = priceInfo[field];
      if (value === undefined || value === null) continue;
      const parsed = parseStructuredUsd(value);
      if (!parsed) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: `x-magento-init:provider.price_info.${field}`, detail: `${field} is malformed` });
      } else if (finalPrice && parsed.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: `x-magento-init:provider.price_info.${field}`, detail: `fixed exact-model page presents an ambiguous ${field} range` });
      }
    }
    if (priceInfo['regular_price'] !== undefined && priceInfo['regular_price'] !== null) {
      const regular = parseStructuredUsd(priceInfo['regular_price']);
      if (!regular) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.price_info.regular_price', detail: 'regular_price is malformed' });
      } else if (finalPrice && BigInt(regular.minor) < BigInt(finalPrice.minor)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'x-magento-init:provider.price_info.regular_price', detail: 'regular_price is lower than current final_price' });
      }
    }
    if (priceInfo['special_price'] !== undefined && priceInfo['special_price'] !== null) {
      const specialRaw = priceInfo['special_price'];
      const special =
        typeof specialRaw === 'string' && specialRaw.includes('$')
          ? parseUsdDisplay(parseFragmentText(specialRaw))
          : parseStructuredUsd(specialRaw);
      if (!special) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.price_info.special_price', detail: 'special_price is malformed' });
      } else if (finalPrice && special.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'x-magento-init:provider.price_info.special_price', detail: 'special_price disagrees with current final_price' });
      }
    }
    const extension = isRecord(priceInfo['extension_attributes']) ? priceInfo['extension_attributes'] : null;
    const taxAdjustments = extension && isRecord(extension['tax_adjustments']) ? extension['tax_adjustments'] : null;
    if (taxAdjustments && taxAdjustments['final_price'] !== undefined && taxAdjustments['final_price'] !== null) {
      const taxFinal = parseStructuredUsd(taxAdjustments['final_price']);
      if (!taxFinal) {
        issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'x-magento-init:provider.tax_adjustments.final_price', detail: 'tax-adjusted final_price is malformed' });
      } else if (finalPrice && taxFinal.minor !== finalPrice.minor) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'x-magento-init:provider.tax_adjustments.final_price', detail: 'tax-adjusted final_price disagrees with current final_price' });
      }
    }
  }
  if (currency !== 'USD') {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'x-magento-init:provider.currency', detail: 'product-bound Magento currency is not USD' });
  }
  const addToCartButton = item['add_to_cart_button'];
  let addToCartUrl: string | null = null;
  if (isRecord(addToCartButton) && typeof addToCartButton['url'] === 'string') {
    addToCartUrl = addToCartButton['url'];
    if (!addToCartUrl.includes(`/product/${route.productId}/`)) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'x-magento-init:provider.add_to_cart_button.url', detail: 'provider cart URL does not bind reviewed product ID' });
    }
  }
  return {
    isAvailable,
    finalPrice,
    formatted,
    currency,
    addToCartUrl,
    materialKey: JSON.stringify([isAvailable, finalPrice?.minor ?? null, formatted?.minor ?? null, currency, addToCartUrl]),
  };
}

interface ParsedAsusOffer {
  availability: UsAvailability;
  availabilityRaw: string;
  conditionRaw: string;
  currency: string;
  price: UsdAmount | null;
  priceEmpty: boolean;
  sellerName: string | null;
  url: string | null;
  materialKey: string;
}

function parseAsusOffer(
  offer: JsonRecord,
  ctx: UsExtractionContext,
  issues: Issue[],
): ParsedAsusOffer | null {
  if (Object.hasOwn(offer, '@type') && !isOfferType(offer['@type'])) {
    issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'structured offer is not an Offer' });
    return null;
  }
  const urlRaw = nonBlank(offer['url'], 2048);
  const urlResolved = urlRaw ? resolveHttpUrl(urlRaw, ctx.capture.finalUrl) : null;
  if (urlResolved !== ctx.route.url) {
    issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'jsonld:offers.url', detail: 'ASUS Offer URL is not the exact reviewed canonical route' });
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
  const availabilityRaw = rawSchemaValue(offer['availability']);
  const availability = mapUsAvailability(offer['availability']);
  if (availability === null) {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'explicit recognized availability required' });
  }
  const conditionRaw = rawSchemaValue(offer['itemCondition']);
  if (offer['itemCondition'] !== undefined && offer['itemCondition'] !== null) {
    const condition = mapUsCondition(offer['itemCondition']);
    if (condition !== 'new') {
      issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'jsonld:offers.itemCondition', detail: 'explicit non-new or unrecognized itemCondition is not eligible' });
    }
  }
  let sellerName: string | null = null;
  if (offer['seller'] !== undefined && offer['seller'] !== null) {
    const seller = offer['seller'];
    const name = isRecord(seller) ? nonBlank(seller['name'], 256) : nonBlank(seller, 256);
    sellerName = name;
    const normalized = (name ?? '').toLowerCase();
    if (!name || (normalized !== 'asus' && normalized !== 'asus eshop usa')) {
      issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.seller', detail: 'offer seller conflicts with ASUS eShop USA direct seller' });
    }
    if (isRecord(seller) && seller['@type'] !== undefined) {
      const type = seller['@type'];
      const organization = type === 'Organization' || (Array.isArray(type) && type.includes('Organization'));
      if (!organization) {
        issues.push({ code: 'SELLER_SEMANTICS_CHANGED', severity: 'row', locator: 'jsonld:offers.seller.@type', detail: 'offer seller is not an Organization' });
      }
    }
  }
  const validity = evaluatePriceValidUntil(offer['priceValidUntil'], ctx.capture, ctx.scope.timezone);
  if (validity === 'expired') {
    issues.push({ code: 'PRICE_EXPIRED', severity: 'row', locator: 'jsonld:offers.priceValidUntil', detail: 'explicit offer validity has expired' });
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
    sellerName,
    url: urlResolved,
    materialKey: JSON.stringify([
      urlResolved,
      currencyRaw,
      price?.minor ?? (priceEmpty ? 'empty' : 'invalid'),
      offer['itemCondition'] === undefined ? null : mapUsCondition(offer['itemCondition']),
      availability,
      sellerName?.toLowerCase() ?? '',
      typeof offer['priceValidUntil'] === 'string' ? offer['priceValidUntil'].trim() : null,
    ]),
  };
}

function parseJsonNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function extractAsus(ctx: UsExtractionContext): Page {
  const issues: Issue[] = [];
  const { inert, document, route, capture, scope } = ctx;

  // Reviewed ASUS eShop USA storefront context.
  const html = findFirst(document, (element) => tagName(element) === 'html');
  const lang = html ? collapseText(attr(html, 'lang') ?? '').toLowerCase() : '';
  const siteNames = findAll(document, (element) => tagName(element) === 'meta')
    .filter((meta) => (attr(meta, 'property') ?? '').toLowerCase() === 'og:site_name')
    .map((meta) => collapseText(attr(meta, 'content') ?? ''));
  const usContextOk =
    /^en(?:-|$)/.test(lang) &&
    siteNames.length > 0 &&
    siteNames.every((name) => name.toLowerCase() === 'asus eshop usa');
  if (!usContextOk) {
    issues.push({
      code: 'REGION_EVIDENCE_UNVERIFIED',
      severity: 'scope',
      locator: 'html[lang]+meta[og:site_name]',
      detail: 'reviewed ASUS eShop USA storefront context is missing or contradicted',
    });
  }

  // Main product container.
  const mainScopes = findAll(document, (element) => hasClass(element, 'product-info-main'));
  if (mainScopes.length !== 1) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'dom:product-info-main', detail: 'single main product info container is missing or ambiguous' });
    return pageFromIssues(issues, null);
  }
  const mainScope = mainScopes[0]!;

  // Magento init bindings: product-bound price provider and form validation initialization.
  const magentoInits = readMagentoInits(inert, issues);
  const providerEntries: Array<{ data: JsonRecord; items: JsonRecord; currency: string }> = [];
  let validationBindingCount = 0;
  for (const root of magentoInits) {
    for (const [selector, components] of Object.entries(root)) {
      if (!isRecord(components)) continue;
      if (selector.trim() === '#product_addtocart_form' && Object.hasOwn(components, 'Magento_Catalog/js/validate-product')) {
        validationBindingCount += 1;
      }
      if (Object.hasOwn(components, 'Magento_Catalog/js/product/view/provider')) {
        const config = components['Magento_Catalog/js/product/view/provider'];
        if (isRecord(config) && isRecord(config['data'])) {
          const data = config['data'];
          if (isRecord(data['items'])) {
            providerEntries.push({
              data,
              items: data['items'],
              currency: typeof data['currency'] === 'string' ? data['currency'].normalize('NFKC').trim() : '',
            });
          }
        }
      }
    }
  }
  if (providerEntries.length === 0) {
    issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'x-magento-init:product/view/provider', detail: 'product-bound Magento price provider is missing' });
    return pageFromIssues(issues, null);
  }
  const providerFacts: ProviderFacts[] = [];
  let providerCurrency = '';
  for (const entry of providerEntries) {
    const keys = Object.keys(entry.items);
    if (keys.length !== 1 || keys[0] !== route.productId) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'x-magento-init:provider.items', detail: 'price provider items do not bind exactly the reviewed Magento product ID' });
      continue;
    }
    providerCurrency = entry.currency;
    const item = entry.items[route.productId];
    if (!isRecord(item)) {
      issues.push({ code: 'STRUCTURE_UNRECOGNIZED', severity: 'scope', locator: 'x-magento-init:provider.items', detail: 'product-bound provider item is malformed' });
      continue;
    }
    providerFacts.push(parseProviderItem(item, entry.currency, route, issues));
  }
  if (providerFacts.length > 1 && new Set(providerFacts.map((facts) => facts.materialKey)).size > 1) {
    issues.push({ code: 'AMBIGUOUS_OFFER', severity: 'scope', locator: 'x-magento-init:provider', detail: 'multiple product-bound price provider entries disagree' });
  }
  const provider = providerFacts[0] ?? null;
  void providerCurrency;

  // JSON-LD Product/Offer authority.
  const ldRoots = parseJsonLdScripts(inert, issues);
  const allProducts = collectJsonLdProducts(ldRoots);
  const mainProducts = allProducts.filter((product) => {
    const sku = product['sku'];
    const skuMatch = typeof sku === 'string' && sku === EXPECTED_PART_NUMBER;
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
    issues.push({ code: 'NO_PRODUCT_JSONLD', severity: 'scope', locator: 'jsonld:Product', detail: 'no ASUS Product JSON-LD bound to exact reviewed route or part number' });
  }
  const productMaterialKeys = new Set<string>();
  const parsedOffers: ParsedAsusOffer[] = [];
  let jsonLdName = '';
  let jsonLdSku = '';
  let jsonLdBrand = '';
  for (const product of mainProducts) {
    const sku = product['sku'];
    if (typeof sku !== 'string' || sku !== EXPECTED_PART_NUMBER) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'jsonld:Product.sku', detail: 'JSON-LD Product sku is not the approved ASUS part number' });
    } else {
      jsonLdSku = sku;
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
    if (!brandName || brandName.toUpperCase() !== 'ASUS') {
      issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'jsonld:Product.brand', detail: 'JSON-LD brand does not match ASUS' });
    } else {
      jsonLdBrand = collapseText(brandName);
    }
    if (product['@id'] !== undefined && product['@id'] !== null) {
      const rawId = nonBlank(product['@id'], 2048);
      if (!rawId || resolveHttpUrl(rawId, capture.finalUrl) !== route.url) {
        issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'jsonld:Product.@id', detail: 'JSON-LD Product @id does not resolve to exact reviewed URL' });
      }
    }
    if (Object.hasOwn(product, 'mpn') && product['mpn'] !== null && product['mpn'] !== undefined) {
      const mpn = nonBlank(product['mpn'], 256);
      if (!mpn || !ALLOWED_JSONLD_MPNS.has(normalizeMpn(mpn))) {
        issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'jsonld:Product.mpn', detail: 'JSON-LD mpn is not consistent with the approved sales-model/part-number pair' });
      }
    }
    const offerInfo = flattenOffers(product['offers']);
    if (offerInfo.unsupported) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'unsupported aggregate/non-Offer JSON-LD offer object' });
    }
    if (offerInfo.offers.length === 0) {
      issues.push({ code: 'NO_OFFER_JSONLD', severity: 'row', locator: 'jsonld:Product.offers', detail: 'ASUS Product Offer is missing' });
    }
    for (const offer of offerInfo.offers) {
      const parsed = parseAsusOffer(offer, ctx, issues);
      if (parsed) parsedOffers.push(parsed);
    }
    productMaterialKeys.add(JSON.stringify([sku, name, brandName, typeof product['mpn'] === 'string' ? normalizeMpn(product['mpn']) : null]));
  }
  if (productMaterialKeys.size > 1) {
    issues.push({ code: 'AMBIGUOUS_MAIN_AUTHORITY', severity: 'scope', locator: 'jsonld:Product', detail: 'multiple main Product JSON-LD authorities disagree' });
  }
  if (parsedOffers.length > 1 && new Set(parsedOffers.map((offer) => offer.materialKey)).size > 1) {
    issues.push({ code: 'AMBIGUOUS_OFFER', severity: 'scope', locator: 'jsonld:Product.offers', detail: 'multiple Product Offer entries disagree' });
  }
  const offer = parsedOffers[0] ?? null;
  if (offer && offer.priceEmpty) {
    if (offer.availability === 'in_stock' || offer.availability === 'preorder') {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'jsonld:offers.price', detail: 'Offer price is missing' });
    }
  }

  // Visible product identity: main title, sales model field, part-number field.
  const titleNodes = findAll(document, (element) => tagName(element) === 'h1' && hasClass(element, 'page-title'));
  const titleValues = [...new Set(titleNodes.map((node) => collapsedText(node)))];
  let title = titleValues[0] ?? '';
  if (titleValues.length === 0) {
    issues.push({ code: 'TITLE_MISSING', severity: 'row', locator: 'dom:h1.page-title', detail: 'visible page title is missing' });
    title = '';
  } else if (titleValues.length > 1) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.page-title', detail: 'repeated page titles disagree' });
  }
  if (title) {
    const problem = boardTitleProblem(title);
    if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:h1.page-title', detail: problem });
  }
  const additionalTitles = findAll(mainScope, (element) => hasClass(element, 'product') && hasClass(element, 'additional') && hasClass(element, 'title'))
    .map((node) => collapsedVisibleText(node))
    .filter((text) => text.length > 0);
  for (const additional of additionalTitles) {
    const problem = boardTitleProblem(additional);
    if (problem) issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:product-info-main.title', detail: problem });
  }
  const salesModelNodes = findAll(mainScope, (element) => attr(element, 'itemprop') === 'sales_model_name');
  const salesModelValues = [...new Set(salesModelNodes.map((node) => collapsedText(node)))];
  const salesModel = salesModelValues[0] ?? '';
  if (salesModelValues.length === 0 || salesModel.length === 0) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'dom:sales_model_name', detail: 'visible sales model field is missing' });
  } else if (salesModelValues.length > 1) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:sales_model_name', detail: 'repeated visible sales model fields disagree' });
  }
  if (salesModel && salesModel !== EXPECTED_SALES_MODEL) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'dom:sales_model_name', detail: 'visible sales model differs from reviewed model' });
  }
  const partNumberNodes = findAll(mainScope, (element) => attr(element, 'itemprop') === 'part_number');
  const partNumberValues = [...new Set(partNumberNodes.map((node) => collapsedText(node)))];
  const partNumber = partNumberValues[0] ?? '';
  if (partNumberValues.length === 0 || partNumber.length === 0) {
    issues.push({ code: 'MPN_MISSING', severity: 'row', locator: 'dom:part_number', detail: 'visible manufacturer part number field is missing' });
  } else if (partNumberValues.length > 1) {
    issues.push({ code: 'IDENTITY_EVIDENCE_CONFLICT', severity: 'row', locator: 'dom:part_number', detail: 'repeated visible part number fields disagree' });
  }
  if (partNumber && partNumber !== EXPECTED_PART_NUMBER) {
    issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'dom:part_number', detail: 'visible manufacturer part number differs from approved exact part number' });
  }

  // Reviewed new-retail lane: no item-specific nonnew marker on this main product.
  const mainScopeText = collapsedVisibleText(mainScope);
  const titleAndLdText = `${title} ${jsonLdName}`;
  const itemSpecificNonNew = /\b(refurbished|recertified|re-?certified|open[\s-]*box|pre[\s-]*owned|used|outlet|renewed|scratch|dent)\b/i;
  if (itemSpecificNonNew.test(mainScopeText) || itemSpecificNonNew.test(titleAndLdText)) {
    issues.push({ code: 'CONDITION_UNKNOWN', severity: 'row', locator: 'dom:product-info-main', detail: 'main product carries an item-specific non-new marker' });
  }

  // Product ID witnesses and purchase form.
  const priceBoxes = findAll(document, (element) => attr(element, 'data-product-id') !== undefined);
  const idWitnesses: string[] = [];
  for (const box of priceBoxes) {
    const id = collapseText(attr(box, 'data-product-id') ?? '');
    idWitnesses.push(id);
    if (id !== route.productId) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:data-product-id', detail: 'price box data-product-id differs from reviewed Magento product ID' });
    }
    const priceBoxId = attr(box, 'data-price-box');
    if (priceBoxId !== undefined && priceBoxId.trim() !== '' && !priceBoxId.includes(`product-id-${route.productId}`)) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:data-price-box', detail: 'price box data-price-box differs from reviewed Magento product ID' });
    }
  }
  const asusBranch: UsAvailability = offer?.availability ?? 'unknown';
  const forms = findAll(document, (element) => tagName(element) === 'form' && attr(element, 'id') === 'product_addtocart_form');
  if (forms.length > 1) {
    issues.push({ code: 'AMBIGUOUS_PRODUCT_FORM', severity: 'scope', locator: 'dom:#product_addtocart_form', detail: 'multiple product purchase forms are present' });
  }
  const form = forms[0] ?? null;
  let formProductSpecific = false;
  let selectedConfigEmpty = false;
  let requiredOptionsAbsent = false;
  let qtyValidationValid = false;
  let formHasPositivePurchaseUI = false;
  if (form) {
    const skuAttr = collapseText(attr(form, 'data-product-sku') ?? '');
    if (skuAttr !== EXPECTED_PART_NUMBER) {
      issues.push({ code: 'MPN_MISMATCH', severity: 'row', locator: 'form:data-product-sku', detail: 'purchase form data-product-sku differs from approved part number' });
    }
    const actionRaw = attr(form, 'action') ?? '';
    const actionResolved = resolveHttpUrl(actionRaw, capture.finalUrl);
    let actionOk = false;
    if (actionResolved) {
      try {
        const parsed = new URL(actionResolved);
        actionOk =
          parsed.origin === route.origin &&
          parsed.pathname.startsWith('/us/checkout/cart/add/') &&
          parsed.pathname.endsWith(`/product/${route.productId}/`);
      } catch {
        actionOk = false;
      }
    }
    if (!actionOk) {
      issues.push({ code: 'PRODUCT_URL_MISMATCH', severity: 'row', locator: 'form[action]', detail: 'purchase form action is not the reviewed product cart-add route' });
    }
    const hiddenProduct = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'product')
      .map((input) => collapseText(attr(input, 'value') ?? ''));
    const hiddenItem = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'item')
      .map((input) => collapseText(attr(input, 'value') ?? ''));
    for (const value of [...hiddenProduct, ...hiddenItem]) {
      idWitnesses.push(value);
      if (value !== route.productId) {
        issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'form:hidden.product', detail: 'purchase form product/item input differs from reviewed Magento product ID' });
      }
    }
    if (hiddenProduct.length === 0 || hiddenItem.length === 0) {
      issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'form:hidden.product', detail: 'purchase form product/item inputs are missing' });
    }
    const selectedConfig = findAll(form, (element) => tagName(element) === 'input' && (attr(element, 'name') ?? '').toLowerCase() === 'selected_configurable_option');
    if (selectedConfig.length === 1) {
      selectedConfigEmpty = (attr(selectedConfig[0]!, 'value') ?? '').trim() === '';
    }
    if (asusBranch === 'in_stock') {
      if (selectedConfig.length !== 1) {
        issues.push({ code: 'PURCHASE_FORM_UNRECOGNIZED', severity: 'row', locator: 'form:selected_configurable_option', detail: 'fixed simple-model selected_configurable_option input is missing' });
      } else if (!selectedConfigEmpty) {
        issues.push({ code: 'PURCHASE_FORM_UNRECOGNIZED', severity: 'row', locator: 'form:selected_configurable_option', detail: 'purchase form has an unresolved configurable selection' });
      }
    }
    const requiredOptions = findAll(form, (element) => {
      const tag = tagName(element);
      if (tag !== 'select' && tag !== 'input' && tag !== 'textarea') return false;
      const name = (attr(element, 'name') ?? '').toLowerCase();
      const isVariant = /^(?:super_attribute|options|bundle_option)/.test(name);
      const required = attr(element, 'required') !== undefined || (attr(element, 'aria-required') ?? '').toLowerCase() === 'true';
      return isVariant && required;
    });
    const variantSelects = findAll(form, (element) => hasClass(element, 'super-attribute-select'));
    requiredOptionsAbsent = requiredOptions.length === 0 && variantSelects.length === 0;
    if (asusBranch === 'in_stock' && !requiredOptionsAbsent) {
      issues.push({ code: 'PURCHASE_FORM_UNRECOGNIZED', severity: 'row', locator: 'form:required-option', detail: 'purchase form has an unresolved required variant or option' });
    }
    const qtyInputs = findAll(form, (element) => {
      if (tagName(element) !== 'input') return false;
      return (attr(element, 'name') ?? '').toLowerCase() === 'qty' || (attr(element, 'id') ?? '').toLowerCase() === 'qty';
    });
    if (asusBranch === 'in_stock' && qtyInputs.length === 0) {
      issues.push({ code: 'PURCHASE_FORM_UNRECOGNIZED', severity: 'row', locator: 'form:qty', detail: 'purchase form quantity input is missing' });
    }
    for (const input of qtyInputs) {
      const minRaw = attr(input, 'min');
      if (minRaw !== undefined && minRaw.trim() !== '') {
        const min = parseJsonNumber(minRaw.trim());
        if (min === null || min > 1) {
          issues.push({ code: 'TERMS_NOT_REGULAR', severity: 'row', locator: 'form:qty[min]', detail: 'quantity minimum greater than one or malformed is not an ordinary single-unit offer' });
        }
      }
      const validateRaw = attr(input, 'data-validate');
      if (validateRaw !== undefined) {
        try {
          const parsed = JSON.parse(validateRaw) as unknown;
          if (isRecord(parsed) && parsed['required-number'] === true) qtyValidationValid = true;
        } catch {
          qtyValidationValid = false;
        }
      }
    }
    if (asusBranch === 'in_stock' && !qtyValidationValid) {
      issues.push({ code: 'PURCHASE_FORM_UNRECOGNIZED', severity: 'row', locator: 'form:qty[data-validate]', detail: 'ordinary quantity validation contract is missing or malformed' });
    }
    const ctoElements = findAll(mainScope, (element) => attr(element, 'data-is-cto') !== undefined || attr(element, 'data-inquiry-available') !== undefined);
    for (const element of ctoElements) {
      const cto = (attr(element, 'data-is-cto') ?? '0').trim();
      const inquiry = (attr(element, 'data-inquiry-available') ?? '0').trim();
      if (cto !== '0' || inquiry !== '0') {
        issues.push({ code: 'PURCHASE_RESTRICTED', severity: 'row', locator: 'dom:data-is-cto', detail: 'item is CTO or inquiry-restricted rather than an ordinary retail purchase form' });
      }
    }
    formProductSpecific = actionOk && hiddenProduct.includes(route.productId) && hiddenItem.includes(route.productId);
    const boxTocart = findAll(form, (element) => hasClass(element, 'box-tocart'));
    const submitButtons = findAll(form, (element) => tagName(element) === 'button' && (attr(element, 'type') ?? '').toLowerCase() === 'submit');
    formHasPositivePurchaseUI = boxTocart.length > 0 && submitButtons.length > 0;
  }
  const limitationElements = findAll(mainScope, (element) => hasClass(element, 'purchase-limitation') && !hasClass(element, 'hide'));
  for (const element of limitationElements) {
    if (collapsedVisibleText(element).length > 0) {
      issues.push({ code: 'PURCHASE_RESTRICTED', severity: 'row', locator: 'dom:purchase-limitation', detail: 'item-specific purchase limitation text is present' });
    }
  }

  // Add To Cart button / negative notification branch.
  const buttons = findAll(mainScope, (element) => attr(element, 'id') === 'product-addtocart-button');
  if (buttons.length > 1) {
    issues.push({ code: 'AMBIGUOUS_PURCHASE_BRANCH', severity: 'scope', locator: 'dom:#product-addtocart-button', detail: 'multiple Add To Cart buttons are present' });
  }
  const button = buttons[0] ?? null;
  const buttonLabel = button ? collapseText(attr(button, 'title') ?? textContentSafe(button)) : '';
  const buttonDisabled = button ? attr(button, 'disabled') !== undefined : false;
  const buttonIsAddToCart = button !== null && /^add\s*to\s*cart$/i.test(buttonLabel);
  const stateTip = findAll(mainScope, (element) => attr(element, 'id') === 'state_tip')[0] ?? null;
  const stateTipText = stateTip ? collapsedVisibleText(stateTip) : '';
  const notifyMeElements = findAll(mainScope, (element) => {
    const text = collapsedVisibleText(element);
    const title = collapseText(attr(element, 'title') ?? '');
    const href = attr(element, 'href') ?? '';
    if (tagName(element) === 'a') {
      return /^notify\s*me$/i.test(text) || /^notify\s*me$/i.test(title) || /productalert\/add\/stock/i.test(href);
    }
    return false;
  });
  const notifyMePresent = notifyMeElements.length > 0;
  const stateTipOut = /\bout of stock\b/i.test(stateTipText);
  const stateTipPreorder = /\bpre-?order\b/i.test(stateTipText);
  const outBranchVisible = notifyMePresent || stateTipOut;
  const preorderVisible = stateTipPreorder || /\bpre-?order\b/i.test(mainScopeText);

  // Visible current main price if present must agree.
  const visiblePriceNodes = findAll(mainScope, (element) => {
    if (!hasClass(element, 'price')) return false;
    // Exclude script/template content and old/was labels; the observed fixed price box is the current price role.
    if (hasClass(element, 'old-price') || hasClass(element, 'price-was')) return false;
    return closest(element, (parent) => hasClass(parent, 'price-box')) !== null;
  });
  const priceRangeNodes = findAll(mainScope, (element) => hasClass(element, 'price-from') || hasClass(element, 'price-to'))
    .filter((element) => collapsedVisibleText(element).length > 0);
  if (priceRangeNodes.length > 0) {
    issues.push({ code: 'PRICE_SEMANTICS_CHANGED', severity: 'row', locator: 'dom:price-box', detail: 'fixed exact-model page presents a visible price range' });
  }
  const visiblePriceAmounts: UsdAmount[] = [];
  for (const node of visiblePriceNodes) {
    const text = collapsedVisibleText(node);
    if (!text) continue;
    const parsed = parseUsdDisplay(text);
    if (!parsed) {
      issues.push({ code: 'PRICE_INVALID', severity: 'row', locator: 'dom:price-box .price', detail: 'visible main price is malformed' });
    } else {
      visiblePriceAmounts.push(parsed);
    }
  }
  if (new Set(visiblePriceAmounts.map((amount) => amount.minor)).size > 1) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:price-box .price', detail: 'replicated visible prices disagree' });
  }
  if (provider?.finalPrice) {
    for (const amount of visiblePriceAmounts) {
      if (!sameUsdAmount(amount, provider.finalPrice)) {
        issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'dom:price-box .price', detail: 'visible main price disagrees with Magento final_price' });
      }
    }
  }

  // Cross-witness price agreement.
  if (offer?.price && provider?.finalPrice && !sameUsdAmount(offer.price, provider.finalPrice)) {
    issues.push({ code: 'PRICE_CONFLICT', severity: 'row', locator: 'jsonld:offers.price', detail: 'JSON-LD Offer price disagrees with product-bound Magento final_price' });
  }
  if (offer?.price && offer.availability === 'in_stock' && !provider?.finalPrice) {
    issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'x-magento-init:provider.price_info.final_price', detail: 'product-bound Magento final_price is missing' });
  }

  // Branch checks.
  const branch = asusBranch;
  let effectivePrice: UsdAmount | null = offer?.price ?? provider?.finalPrice ?? null;
  let stock: 'in_stock' | 'out' | 'preorder' | 'unknown' = 'unknown';
  const availabilityRaw = offer?.availabilityRaw ?? '';
  let formInitializationState = 'not_positive_branch';
  if (branch === 'in_stock') {
    stock = 'in_stock';
    if (provider?.isAvailable !== true) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'x-magento-init:provider.is_available', detail: 'InStock Offer requires product-bound is_available:true' });
    }
    if (outBranchVisible) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:state_tip', detail: 'visible Notify me/out-of-stock branch conflicts with InStock Offer' });
    }
    if (!offer?.price) {
      issues.push({ code: 'PRICE_MISSING', severity: 'row', locator: 'jsonld:offers.price', detail: 'InStock Offer price is missing' });
    }
    if (!form) {
      issues.push({ code: 'PURCHASE_BRANCH_MISSING', severity: 'row', locator: 'form#product_addtocart_form', detail: 'positive branch has no purchase form' });
    }
    if (!button || !buttonIsAddToCart) {
      issues.push({ code: 'PURCHASE_BRANCH_MISSING', severity: 'row', locator: 'dom:#product-addtocart-button', detail: 'positive branch has no Add To Cart purchase button' });
    }
    const formInitializationValid =
      form !== null &&
      formProductSpecific &&
      selectedConfigEmpty &&
      requiredOptionsAbsent &&
      qtyValidationValid &&
      validationBindingCount > 0;
    if (button && buttonIsAddToCart) {
      if (buttonDisabled) {
        if (!formInitializationValid) {
          issues.push({
            code: 'DISABLED_BUTTON_UNRECOGNIZED',
            severity: 'row',
            locator: 'dom:#product-addtocart-button',
            detail: `disabled Add To Cart outside recognized initialization branch: form=${form ? 'present' : 'absent'} validationBinding=${validationBindingCount > 0} productForm=${formProductSpecific} selectedConfigEmpty=${selectedConfigEmpty} requiredOptionsAbsent=${requiredOptionsAbsent} qtyValidation=${qtyValidationValid} boxTocart=${formHasPositivePurchaseUI}`,
          });
        } else {
          formInitializationState = 'disabled_initialization_branch';
        }
      } else if (!formInitializationValid) {
        issues.push({
          code: 'DISABLED_BUTTON_UNRECOGNIZED',
          severity: 'row',
          locator: 'dom:#product-addtocart-button',
          detail: `enabled Add To Cart button outside recognized initialization branch: form=${form ? 'present' : 'absent'} validationBinding=${validationBindingCount > 0} productForm=${formProductSpecific} selectedConfigEmpty=${selectedConfigEmpty} requiredOptionsAbsent=${requiredOptionsAbsent} qtyValidation=${qtyValidationValid} boxTocart=${formHasPositivePurchaseUI}`,
        });
      } else {
        formInitializationState = 'enabled_initialization_branch';
      }
    }
    if (!formHasPositivePurchaseUI && form) {
      issues.push({ code: 'PURCHASE_BRANCH_MISSING', severity: 'row', locator: 'form#product_addtocart_form', detail: 'purchase form lacks ordinary box-tocart single-unit controls' });
    }
  } else if (branch === 'out') {
    stock = 'out';
    if (provider?.isAvailable !== false) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:state_tip', detail: 'OutOfStock Offer requires product-bound is_available:false' });
    }
    if (!outBranchVisible) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:state_tip', detail: 'visible Notify me/out-of-stock negative branch is missing' });
    }
    if (buttonIsAddToCart) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:#product-addtocart-button', detail: 'Add To Cart button conflicts with consistent negative out-of-stock branch' });
    }
    if (form && formHasPositivePurchaseUI) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'form#product_addtocart_form', detail: 'positive purchase form controls conflict with out-of-stock branch' });
    }
    formInitializationState = 'out_branch_no_purchase_branch';
    effectivePrice = provider?.finalPrice ?? offer?.price ?? null;
    if (!effectivePrice && offer?.price) effectivePrice = offer.price;
  } else if (branch === 'preorder') {
    stock = 'preorder';
    if (!preorderVisible) {
      issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'dom:product-info-main', detail: 'explicit visible preorder state is missing' });
    }
    if (outBranchVisible) {
      issues.push({ code: 'AVAILABILITY_CONFLICT', severity: 'row', locator: 'dom:state_tip', detail: 'out-of-stock/Notify me branch conflicts with PreOrder availability' });
    }
    formInitializationState = 'preorder_branch';
    effectivePrice = provider?.finalPrice ?? offer?.price ?? null;
  } else {
    issues.push({ code: 'AVAILABILITY_UNKNOWN', severity: 'row', locator: 'jsonld:offers.availability', detail: 'availability is missing, backordered or unrecognized' });
  }

  // At least one independent product-ID witness must survive; every present witness agreed above.
  if (idWitnesses.length === 0) {
    issues.push({ code: 'PRODUCT_MISMATCH', severity: 'row', locator: 'dom:data-product-id', detail: 'no independent main-product ID witness is present' });
  }

  if (issues.length > 0) return pageFromIssues(issues, null);
  if (title.length === 0 || !provider || (stock !== 'out' && !effectivePrice)) {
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
    brand: 'ASUS',
    mpn: route.mpn,
    attrs: {
      productId: route.productId,
      salesModel,
      manufacturerPartNumber: partNumber,
      jsonLdSku,
      jsonLdBrand,
      availabilityRaw,
      conditionRaw: offer?.conditionRaw ?? '',
      conditionBasis: 'reviewed_eshop_us_new_retail_lane_without_nonnew_marker',
      sellerBasis: 'reviewed_first_party_single_seller_us_checkout_catalog',
      regionStatus: usContextOk ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED',
      formInitialization: formInitializationState,
      priceBasis: 'magento_final_price+jsonld_offer+visible_if_present',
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

function textContentSafe(element: DomElement): string {
  return collapsedText(element);
}

export class AsusEshopUsAdapter implements Adapter {
  readonly key = ROUTE.sourceKey;
  readonly version: string;

  constructor(version = '1.0.0') {
    this.version = version;
  }

  decode(scope: SourceScope, capture: Capture): Page {
    return runUsDecode(ROUTE, scope, capture, null, extractAsus);
  }

  decodeRequired(scope: SourceScope, capture: Capture, required: DailyRequiredRequest): Page {
    return runUsDecode(ROUTE, scope, capture, required, extractAsus);
  }
}

export const ASUS_ESHOP_US_ROUTE: UsProductRoute = ROUTE;
