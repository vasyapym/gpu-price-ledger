import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST } from './request.js';
import { usOnlineRegion } from '../region.js';
import { AsusEshopUsAdapter } from './adapter.js';

export const source = defineSource({
  key: 'asus-eshop-us',
  release: 1,
  status: 'active',
  market: 'us-online',
  storeName: 'ASUS eShop USA',
  homepage: 'https://eshop.asus.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', make: (version) => new AsusEshopUsAdapter(version) },
  verifyRegion: usOnlineRegion,
});
