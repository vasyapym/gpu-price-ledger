import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST } from './request.js';
import { usOnlineRegion } from '../region.js';
import { productPage } from '../product-page.js';
import { read } from './read.js';

const storeName = 'Aztek Computers';

export const source = defineSource({
  key: 'aztekcomputers',
  release: 1,
  status: 'active',
  market: 'us-online',
  storeName,
  homepage: 'https://www.aztekcomputers.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', make: productPage({ request: REVIEWED_REQUEST, storeName, read }) },
  verifyRegion: usOnlineRegion,
});
