import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST, REVIEWED_SCOPE } from './request.js';
import { moscowOnlyRegion } from '../region.js';
import { StrictKnsDailyAdapter } from './daily-adapter.js';

export const source = defineSource({
  key: 'kns',
  release: 1,
  status: 'active',
  market: 'ru-moscow',
  storeName: 'KNS',
  homepage: 'https://www.kns.ru/',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: REVIEWED_SCOPE.assortment,
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', listingRows: true, make: (version) => new StrictKnsDailyAdapter(version) },
  verifyRegion: moscowOnlyRegion,
});
