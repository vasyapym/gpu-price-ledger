/**
 * Reviewed US-online product routes and identity descriptors (catalog/watchlist revision us-1).
 * These are literal reviewed mappings, not a host-wide allowlist: each source admits exactly one
 * product route and product ID pair.
 */
export const US_SOURCE_KEYS = ['beachaudio', 'hssl', 'staples', 'asus-eshop-us'] as const;
export type UsSourceKey = (typeof US_SOURCE_KEYS)[number];

export type UsProductRoute = {
  sourceKey: UsSourceKey;
  sellerKey: string;
  sellerName: string;
  homepage: string;
  origin: string;
  productId: string;
  mpn: string;
  url: string;
  key: string;
  listingKey: string;
  boardSlug: string;
  configSlug: string;
  assortment: string;
  adapterBuild: string;
  requestContextId: string;
  marketKey: 'us-online';
  country: 'US';
  locale: 'en-US';
  channel: 'web';
  timezone: 'America/New_York';
  boundaryVersion: number;
  policyVersion: number;
  rulesVersion: string;
  catalogVersion: string;
};

const BEACHAUDIO_URL =
  'https://www.beachaudio.com/msi-rtx5060ti16gventus2xocblackplus-vga-msi-rtx-5060-ti-16g-ventus-2x-oc-black-plus-r/';
const HSSL_URL =
  'https://hssl.us/msi-nvidia-geforce-rtx-5060-ti-pci-express-5-0-x16-16gb-gddr7-displayport-x-3-v2-1b-hdmi-x-1-as-specified-in-hdmi-2-1b-up-to-4k-480hz-or-8k-120hz-with-dsc-gaming-vrr-hdr-g506t-16v2cbp/';
const STAPLES_URL =
  'https://www.staples.com/pny-geforce-rtx-5060-gddr7-gen-5-nvidia-geforce-pci-express-5-0-8gb-gaming-graphics-card-28-mhz-black-vcg50608dfxpb1-o/product_24645449';
const ASUS_URL =
  'https://eshop.asus.com/us/90yv0n10-mvaa00-asus-prime-geforce-rtxtm-5060-8gb-gddr7-oc-edition.html';

export const US_PRODUCT_ROUTES: Readonly<Record<UsSourceKey, UsProductRoute>> = {
  beachaudio: {
    sourceKey: 'beachaudio',
    sellerKey: 'beachaudio',
    sellerName: 'Beach Audio',
    homepage: 'https://www.beachaudio.com',
    origin: 'https://www.beachaudio.com',
    productId: '21290716',
    mpn: 'G506T-16V2CBP',
    url: BEACHAUDIO_URL,
    key: 'product:21290716',
    listingKey: 'product:21290716',
    boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
    assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
    adapterBuild: 'beachaudio@1.0.0',
    requestContextId: 'beachaudio-us-online-v1',
    marketKey: 'us-online',
    country: 'US',
    locale: 'en-US',
    channel: 'web',
    timezone: 'America/New_York',
    boundaryVersion: 1,
    policyVersion: 1,
    rulesVersion: 'us-1',
    catalogVersion: 'us-1',
  },
  hssl: {
    sourceKey: 'hssl',
    sellerKey: 'hssl',
    sellerName: 'HSSL Technologies',
    homepage: 'https://hssl.us',
    origin: 'https://hssl.us',
    productId: 'HS-MSI-G506T-16V2CBP',
    mpn: 'G506T-16V2CBP',
    url: HSSL_URL,
    key: 'product:HS-MSI-G506T-16V2CBP',
    listingKey: 'product:HS-MSI-G506T-16V2CBP',
    boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
    assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
    adapterBuild: 'hssl@1.0.0',
    requestContextId: 'hssl-us-online-v1',
    marketKey: 'us-online',
    country: 'US',
    locale: 'en-US',
    channel: 'web',
    timezone: 'America/New_York',
    boundaryVersion: 1,
    policyVersion: 1,
    rulesVersion: 'us-1',
    catalogVersion: 'us-1',
  },
  staples: {
    sourceKey: 'staples',
    sellerKey: 'staples',
    sellerName: 'Staples',
    homepage: 'https://www.staples.com',
    origin: 'https://www.staples.com',
    productId: '24645449',
    mpn: 'VCG50608DFXPB1-O',
    url: STAPLES_URL,
    key: 'product:24645449',
    listingKey: 'product:24645449',
    boardSlug: 'pny-rtx-5060-8gb-oc-dual-fan',
    configSlug: 'rtx-5060-8gb-gddr7-desktop',
    assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop',
    adapterBuild: 'staples@1.0.0',
    requestContextId: 'staples-us-online-v1',
    marketKey: 'us-online',
    country: 'US',
    locale: 'en-US',
    channel: 'web',
    timezone: 'America/New_York',
    boundaryVersion: 1,
    policyVersion: 1,
    rulesVersion: 'us-1',
    catalogVersion: 'us-1',
  },
  'asus-eshop-us': {
    sourceKey: 'asus-eshop-us',
    sellerKey: 'asus-eshop-us',
    sellerName: 'ASUS eShop USA',
    homepage: 'https://eshop.asus.com',
    origin: 'https://eshop.asus.com',
    productId: '38884',
    mpn: 'PRIME-RTX5060-O8G',
    url: ASUS_URL,
    key: 'product:38884',
    listingKey: 'product:38884',
    boardSlug: 'asus-prime-rtx-5060-8gb-oc',
    configSlug: 'rtx-5060-8gb-gddr7-desktop',
    assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop',
    adapterBuild: 'asus-eshop-us@1.0.0',
    requestContextId: 'asus-eshop-us-us-online-v1',
    marketKey: 'us-online',
    country: 'US',
    locale: 'en-US',
    channel: 'web',
    timezone: 'America/New_York',
    boundaryVersion: 1,
    policyVersion: 1,
    rulesVersion: 'us-1',
    catalogVersion: 'us-1',
  },
};

export function isUsSourceKey(value: string): value is UsSourceKey {
  return (US_SOURCE_KEYS as readonly string[]).includes(value);
}

export function usProductRoute(sourceKey: string): UsProductRoute | null {
  return isUsSourceKey(sourceKey) ? US_PRODUCT_ROUTES[sourceKey] : null;
}

/** Exact reviewed product route allowlist check; rejects swapped IDs, slugs, queries, hosts and port variants. */
export function isReviewedUsProductUrl(sourceKey: UsSourceKey, raw: string): boolean {
  return raw === US_PRODUCT_ROUTES[sourceKey].url;
}

export function usProductRouteForUrl(raw: string): UsProductRoute | null {
  for (const key of US_SOURCE_KEYS) {
    if (US_PRODUCT_ROUTES[key].url === raw) return US_PRODUCT_ROUTES[key];
  }
  return null;
}
