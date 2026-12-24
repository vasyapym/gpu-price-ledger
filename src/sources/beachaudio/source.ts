import { ADR_0003_POLICY, defineSource } from '../define.js';
import { usOnlineRegion } from '../region.js';
import { BeachAudioAdapter } from './adapter.js';

export const source = defineSource({
  key: 'beachaudio',
  market: 'us-online',
  storeName: 'Beach Audio',
  homepage: 'https://www.beachaudio.com',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [
    { mpn: 'G506T-16V2CBP', productId: '21290716', url: 'https://www.beachaudio.com/msi-rtx5060ti16gventus2xocblackplus-vga-msi-rtx-5060-ti-16g-ventus-2x-oc-black-plus-r/' },
  ],
  adapter: { version: '1.0.0', make: (version) => new BeachAudioAdapter(version) },
  verifyRegion: usOnlineRegion,
});
