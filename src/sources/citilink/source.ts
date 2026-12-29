import { ADR_0003_POLICY, defineSource } from '../define.js';
import { matchScopeRegion } from '../region.js';
import { StrictCitilinkDailyAdapter } from './daily-adapter.js';
import { inspectCitilinkCapture } from './inspect.js';

export const source = defineSource({
  key: 'citilink',
  release: 2,
  status: 'active',
  market: 'ru-moscow',
  storeName: 'Ситилинк',
  homepage: 'https://www.citilink.ru',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-3060-12gb|rtx-5060-ti-16gb|rtx-5070-ti-16gb|rtx-5070-12gb',
  requestHeaders: { 'Cookie': '_space=msk_cl' },
  legacyRequestContextId: 'citilink-msk_cl-v1',
  publicLink: 'origin',
  itemUrlProblem: ({ productId, url }) => {
    const { pathname } = new URL(url);
    return pathname.startsWith('/product/') && pathname.endsWith(`-${productId}/`)
      ? null : 'Citilink URL product ID mismatch';
  },
  items: [
    { mpn: 'NE63060U19K9-PG190L', productId: '2192810', url: 'https://www.citilink.ru/product/videokarta-palit-pci-e-4-0-pa-rtx3060-infinity-2-oc-nv-rtx3060-12gb-19-2192810/' },
    { mpn: 'DUAL-RTX5060TI-O16G', productId: '2100619', url: 'https://www.citilink.ru/product/videokarta-asus-pci-e-4-0-dual-rtx5060ti-o16g-nv-rtx-5060-ti-16gb-128bi-2100619/' },
    { mpn: 'GV-N507TGAMING OC-16GD', productId: '2083401', url: 'https://www.citilink.ru/product/videokarta-gigabyte-pci-e-gv-n507tgaming-oc-16gd-1-0-nv-rtx5070ti-16gb-2083401/' },
    { mpn: 'DUAL-RTX5070-O12G', productId: '2106127', url: 'https://www.citilink.ru/product/videokarta-asus-pci-e-5-0-dual-rtx5070-o12g-nv-rtx5070-12gb-192bit-gdd-2106127/' },
  ],
  adapter: { version: '2.0.0', make: (version) => new StrictCitilinkDailyAdapter(version) },
  verifyRegion: matchScopeRegion,
  inspectCapture: inspectCitilinkCapture,
});
