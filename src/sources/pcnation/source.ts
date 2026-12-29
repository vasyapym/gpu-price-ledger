import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST, RTX5070_REQUEST } from './request.js';
import { usOnlineRegion } from '../region.js';
import { productPage } from '../product-page.js';
import { read } from './read.js';

const storeName = 'PCNation';

export const source = defineSource({
  key: 'pcnation',
  release: 2,
  status: 'active',
  market: 'us-online',
  storeName,
  homepage: 'https://www.pcnation.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop|rtx-5070-12gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST), itemOf(RTX5070_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: {
    version: '1.0.0',
    make: productPage({ request: REVIEWED_REQUEST, moreRequests: [RTX5070_REQUEST], storeName, read }),
  },
  verifyRegion: usOnlineRegion,
});
