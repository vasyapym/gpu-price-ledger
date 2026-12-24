import { ADR_0003_POLICY, defineSource } from '../define.js';
import { moscowOnlyRegion } from '../region.js';
import { StrictKnsDailyAdapter } from './daily-adapter.js';

export const source = defineSource({
  key: 'kns',
  market: 'ru-moscow',
  storeName: 'KNS',
  homepage: 'https://www.kns.ru/',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb',
  items: [
    { mpn: 'DUAL-RTX5060TI-O16G', productId: '758716', url: 'https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/' },
  ],
  adapter: { version: '1.0.0', make: (version) => new StrictKnsDailyAdapter(version) },
  verifyRegion: moscowOnlyRegion,
});
