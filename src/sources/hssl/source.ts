import { ADR_0003_POLICY, defineSource } from '../define.js';
import { usOnlineRegion } from '../region.js';
import { HsslAdapter } from './adapter.js';

export const source = defineSource({
  key: 'hssl',
  market: 'us-online',
  storeName: 'HSSL Technologies',
  homepage: 'https://hssl.us',
  trustClass: 'B',
  policy: ADR_0003_POLICY,
  assortment: 'watchlist:rtx-5060-ti-16gb-gddr7-desktop',
  items: [
    { mpn: 'G506T-16V2CBP', productId: 'HS-MSI-G506T-16V2CBP', url: 'https://hssl.us/msi-nvidia-geforce-rtx-5060-ti-pci-express-5-0-x16-16gb-gddr7-displayport-x-3-v2-1b-hdmi-x-1-as-specified-in-hdmi-2-1b-up-to-4k-480hz-or-8k-120hz-with-dsc-gaming-vrr-hdr-g506t-16v2cbp/' },
  ],
  adapter: { version: '1.0.0', make: (version) => new HsslAdapter(version) },
  verifyRegion: usOnlineRegion,
});
