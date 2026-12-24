import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST } from './request.js';
import { usOnlineRegion } from '../region.js';
import { StaplesAdapter } from './adapter.js';

export const source = defineSource({
  key: 'staples',
  market: 'us-online',
  storeName: 'Staples',
  homepage: 'https://www.staples.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-8gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', make: (version) => new StaplesAdapter(version) },
  verifyRegion: usOnlineRegion,
});
