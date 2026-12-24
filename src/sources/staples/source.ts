import { ADR_0003_POLICY, defineSource } from '../define.js';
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
  items: [
    { mpn: 'VCG50608DFXPB1-O', productId: '24645449', url: 'https://www.staples.com/pny-geforce-rtx-5060-gddr7-gen-5-nvidia-geforce-pci-express-5-0-8gb-gaming-graphics-card-28-mhz-black-vcg50608dfxpb1-o/product_24645449' },
  ],
  adapter: { version: '1.0.0', make: (version) => new StaplesAdapter(version) },
  verifyRegion: usOnlineRegion,
});
