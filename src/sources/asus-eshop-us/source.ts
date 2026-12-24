import { ADR_0003_POLICY, defineSource } from '../define.js';
import { usOnlineRegion } from '../region.js';
import { AsusEshopUsAdapter } from './adapter.js';

export const source = defineSource({
  key: 'asus-eshop-us',
  market: 'us-online',
  storeName: 'ASUS eShop USA',
  homepage: 'https://eshop.asus.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop',
  items: [
    { mpn: 'PRIME-RTX5060-O8G', productId: '38884', url: 'https://eshop.asus.com/us/90yv0n10-mvaa00-asus-prime-geforce-rtxtm-5060-8gb-gddr7-oc-edition.html' },
  ],
  adapter: { version: '1.0.0', make: (version) => new AsusEshopUsAdapter(version) },
  verifyRegion: usOnlineRegion,
});
