import { ADR_0003_POLICY, defineSource } from '../define.js';
import { matchScopeRegion } from '../region.js';
import { StrictRegardDailyAdapter } from './daily-adapter.js';
import { inspectRegardCapture } from './inspect.js';

export const source = defineSource({
  key: 'regard',
  release: 3,
  status: 'active',
  market: 'ru-moscow',
  storeName: 'Регард',
  homepage: 'https://www.regard.ru',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-3060-12gb|rtx-5060-ti-16gb|rtx-5070-ti-16gb|rtx-5070-12gb',
  legacyRequestContextId: 'regard-moscow-v1',
  publicLink: 'origin',
  itemUrlProblem: ({ productId, url }) =>
    new URL(url).pathname.startsWith(`/product/${productId}/`)
      ? null : 'Regard URL product ID mismatch',
  items: [
    { mpn: 'NE63060U19K9-PG190L', productId: '795365', url: 'https://www.regard.ru/product/795365/videokarta-nvidia-geforce-rtx-3060-palit-infinity-2-oc-12gb-ne63060u19k9-pg190l' },
    { mpn: 'DUAL-RTX5060TI-O16G', productId: '493607', url: 'https://www.regard.ru/product/493607/videokarta-nvidia-geforce-rtx-5060-ti-asus-oc-16gb-dual-rtx5060ti-o16g' },
    { mpn: 'GV-N507TGAMING OC-16GD', productId: '730436', url: 'https://www.regard.ru/product/730436/videokarta-nvidia-geforce-rtx-5070-ti-gigabyte-gaming-oc-16gb-gv-n507tgaming-oc-16gd' },
    { mpn: 'DUAL-RTX5070-O12G', productId: '745582', url: 'https://www.regard.ru/product/745582/videokarta-nvidia-geforce-rtx-5070-asus-oc-12gb-dual-rtx5070-o12g' },
  ],
  adapter: { version: '3.0.0', make: (version) => new StrictRegardDailyAdapter(version) },
  verifyRegion: matchScopeRegion,
  inspectCapture: inspectRegardCapture,
});
