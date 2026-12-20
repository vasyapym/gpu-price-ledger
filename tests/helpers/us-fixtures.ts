import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  Capture,
  DailyRequiredRequest,
  Page,
  SourceScope,
} from '../../src/domain/adapter.ts';
import {
  US_PRODUCT_ROUTES,
  type UsProductRoute,
  type UsSourceKey,
} from '../../src/domain/us-routes.ts';

export const US_FIXTURE_FILES: Record<UsSourceKey, string> = {
  beachaudio: 'fixtures/sources/us/pages/beachaudio-product.html',
  hssl: 'fixtures/sources/us/pages/hssl-product.html',
  staples: 'fixtures/sources/us/pages/staples-product.html',
  'asus-eshop-us': 'fixtures/sources/us/pages/asus-eshop-us-product.html',
};

export const US_CAPTURE_TIME = '2026-12-20T18:00:00.000Z';

export function usRoute(sourceKey: UsSourceKey): UsProductRoute {
  return US_PRODUCT_ROUTES[sourceKey];
}

export async function loadUsFixture(sourceKey: UsSourceKey): Promise<string> {
  return readFile(path.resolve(US_FIXTURE_FILES[sourceKey]), 'utf8');
}

export function usScope(
  sourceKey: UsSourceKey,
  overrides: Partial<SourceScope> = {},
): SourceScope {
  const route = usRoute(sourceKey);
  return {
    sourceKey,
    country: 'US',
    region: null,
    locale: 'en-US',
    channel: 'web',
    assortment: route.assortment,
    boundaryVersion: 1,
    timezone: 'America/New_York',
    ...overrides,
  };
}

export function usRequired(
  sourceKey: UsSourceKey,
  overrides: Partial<DailyRequiredRequest> = {},
): DailyRequiredRequest {
  const route = usRoute(sourceKey);
  return {
    key: route.key,
    url: route.url,
    origin: route.origin,
    productId: route.productId,
    mpn: route.mpn,
    boardSlug: route.boardSlug,
    configSlug: route.configSlug,
    sellerKey: route.sellerKey,
    requestContextId: route.requestContextId,
    purpose: 'product',
    ...overrides,
  };
}

export function usCapture(
  sourceKey: UsSourceKey,
  html: string,
  overrides: Partial<Capture> = {},
): Capture {
  const route = usRoute(sourceKey);
  return {
    requestKey: route.key,
    url: route.url,
    finalUrl: route.url,
    status: 200,
    bytes: new TextEncoder().encode(html),
    fetchedAt: US_CAPTURE_TIME,
    verifiedAt: US_CAPTURE_TIME,
    ...overrides,
  };
}

export function replaceOnce(html: string, needle: string, replacement: string): string {
  const index = html.indexOf(needle);
  assert.ok(index >= 0, `fixture fragment not found: ${needle.slice(0, 80)}`);
  return html.slice(0, index) + replacement + html.slice(index + needle.length);
}

export function replaceAllText(html: string, needle: string, replacement: string): string {
  assert.ok(html.includes(needle), `fixture fragment not found: ${needle.slice(0, 80)}`);
  return html.split(needle).join(replacement);
}

export function mutateJsonLd(
  html: string,
  mutate: (value: unknown, index: number) => void,
): string {
  let count = 0;
  const pattern = /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  const output = html.replace(pattern, (full: string, body: string) => {
    const parsed = JSON.parse(body) as unknown;
    mutate(parsed, count);
    count += 1;
    return full.replace(body, JSON.stringify(parsed));
  });
  assert.ok(count > 0, 'no JSON-LD script took the mutation');
  return output;
}

export function firstJsonLdProduct(value: unknown): Record<string, unknown> {
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (item && typeof item === 'object' && (item as Record<string, unknown>)['@type'] === 'Product') {
      return item as Record<string, unknown>;
    }
  }
  throw new Error('fixture has no Product JSON-LD');
}

export function jsonLdOffer(product: Record<string, unknown>): Record<string, unknown> {
  const offers = product['offers'];
  assert.ok(offers && typeof offers === 'object' && !Array.isArray(offers));
  return offers as Record<string, unknown>;
}

export function mutateBcData(
  html: string,
  mutate: (value: Record<string, unknown>) => void,
): string {
  const pattern = /var BCData = (\{[\s\S]*?\});/;
  const match = pattern.exec(html);
  assert.ok(match?.[1], 'fixture has no BCData assignment');
  const parsed = JSON.parse(match[1]) as Record<string, unknown>;
  mutate(parsed);
  return html.replace(match[0], `var BCData = ${JSON.stringify(parsed)};`);
}

export function bcAttributes(parsed: Record<string, unknown>): Record<string, unknown> {
  const attributes = parsed['product_attributes'];
  assert.ok(attributes && typeof attributes === 'object' && !Array.isArray(attributes));
  return attributes as Record<string, unknown>;
}

export function mutateNextData(
  html: string,
  mutate: (value: Record<string, unknown>) => void,
): string {
  const pattern = /(<script id="__NEXT_DATA__" type="application\/json">)([\s\S]*?)(<\/script>)/;
  const match = pattern.exec(html);
  assert.ok(match?.[2], 'fixture has no __NEXT_DATA__ script');
  const parsed = JSON.parse(match[2]) as Record<string, unknown>;
  mutate(parsed);
  return html.slice(0, match.index) + match[1] + JSON.stringify(parsed) + match[3] + html.slice(match.index! + match[0].length);
}

export function nextDataStaplesState(
  parsed: Record<string, unknown>,
): {
  skuData: Record<string, unknown>;
  activeProduct: Record<string, unknown>;
  item: Record<string, unknown>;
  product: Record<string, unknown>;
  price: Record<string, unknown>;
  inventory: Record<string, unknown>;
  invItem: Record<string, unknown>;
} {
  const props = parsed['props'] as Record<string, unknown>;
  const initial = props['initialStateOrStore'] as Record<string, unknown>;
  const skuState = initial['skuState'] as Record<string, unknown>;
  const skuData = skuState['skuData'] as Record<string, unknown>;
  const items = skuData['items'] as Record<string, unknown>[];
  const item = items[0]!;
  return {
    skuData,
    activeProduct: skuState['activeProduct'] as Record<string, unknown>,
    item,
    product: item['product'] as Record<string, unknown>,
    price: item['price'] as Record<string, unknown>,
    inventory: item['inventory'] as Record<string, unknown>,
    invItem: ((item['inventory'] as Record<string, unknown>)['items'] as Record<string, unknown>[])[0]!,
  };
}

export function mutateMagentoInit(
  html: string,
  mutate: (value: Record<string, unknown>, index: number) => void,
): string {
  let count = 0;
  const pattern = /(<script type="text\/x-magento-init">)([\s\S]*?)(<\/script>)/g;
  const output = html.replace(pattern, (full: string, open: string, body: string, close: string) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    mutate(parsed, count);
    count += 1;
    return `${open}${JSON.stringify(parsed)}${close}`;
  });
  assert.ok(count > 0, 'no x-magento-init script took the mutation');
  return output;
}

export function magentoProviderData(value: Record<string, unknown>): Record<string, unknown> {
  const star = value['*'] as Record<string, unknown>;
  const provider = star['Magento_Catalog/js/product/view/provider'] as Record<string, unknown>;
  return provider['data'] as Record<string, unknown>;
}

export function assertNoRow(page: Page, code?: string): void {
  assert.equal(page.rows.length, 0, `expected no row, got ${page.rows.length}`);
  if (code) {
    assert.ok(
      page.issues.some((issue) => issue.code === code),
      `expected issue ${code}, got ${page.issues.map((issue) => issue.code).join(',')}`,
    );
  }
}
