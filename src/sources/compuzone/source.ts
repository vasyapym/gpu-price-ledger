import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { marketFor } from '../../markets.js';
import { intlProductPage } from '../intl/product-page.js';
import { krOnlineRegion } from '../region.js';
import { REVIEWED_REQUEST } from './request.js';
import { read } from './read.js';

const storeName = '컴퓨존';
const market = marketFor('kr-online');

export const source = defineSource({
  key: 'compuzone',
  release: 1,
  status: 'active',
  market: 'kr-online',
  storeName,
  homepage: 'https://www.compuzone.co.kr',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: {
    version: '1.0.0',
    make: intlProductPage({
      request: REVIEWED_REQUEST,
      storeName,
      market,
      read,
      identity: {
        gtin: '4711387994306',
        namePatterns: [/^(?!.*(?:EVO|WHITE|8GB)).*DUAL.*RTX\s*5060\s*Ti.*OC.*D7.*16GB/i],
      },
    }),
  },
  verifyRegion: krOnlineRegion,
});
