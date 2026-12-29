import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { marketFor } from '../../markets.js';
import { intlProductPage } from '../intl/product-page.js';
import { jpOnlineRegion } from '../region.js';
import { REVIEWED_REQUEST, RTX5070_REQUEST } from './request.js';
import { read } from './read.js';

const storeName = 'パソコン工房';
const market = marketFor('jp-online');

export const source = defineSource({
  key: 'pckoubou',
  release: 2,
  status: 'active',
  market: 'jp-online',
  storeName,
  homepage: 'https://www.pc-koubou.jp',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop|rtx-5070-12gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST), itemOf(RTX5070_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: {
    version: '1.0.0',
    make: intlProductPage({ request: REVIEWED_REQUEST, moreRequests: [RTX5070_REQUEST], storeName, market, read }),
  },
  verifyRegion: jpOnlineRegion,
});
