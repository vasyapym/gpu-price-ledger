import { ADR_0003_POLICY, defineSource, itemOf } from '../define.js';
import { REVIEWED_REQUEST } from './request.js';
import { usOnlineRegion } from '../region.js';
import { BeachAudioAdapter } from './adapter.js';

export const source = defineSource({
  key: 'beachaudio',
  release: 1,
  status: 'active',
  market: 'us-online',
  storeName: 'Beach Audio',
  homepage: 'https://www.beachaudio.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [itemOf(REVIEWED_REQUEST)],
  reviewedRequest: REVIEWED_REQUEST,
  adapter: { version: '1.0.0', make: (version) => new BeachAudioAdapter(version) },
  verifyRegion: usOnlineRegion,
});
