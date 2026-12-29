import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { marketFor } from '../../markets.js';
import { intlProductPage } from '../intl/product-page.js';
import { twOnlineRegion } from '../region.js';
import { REVIEWED_REQUEST } from './request.js';
import { read } from './read.js';

const storeName = '欣亞數位';
const market = marketFor('tw-online');

export const source = defineSource({
  key: 'sinya',
  release: 1,
  status: 'active',
  market: 'tw-online',
  storeName,
  homepage: 'https://www.sinya.com.tw',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', make: intlProductPage({ request: REVIEWED_REQUEST, storeName, market, read }) },
  verifyRegion: twOnlineRegion,
});
