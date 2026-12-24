import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'hssl', market: 'us-online' },
  {
    mpn: 'G506T-16V2CBP',
    productId: 'HS-MSI-G506T-16V2CBP',
    url: 'https://hssl.us/msi-nvidia-geforce-rtx-5060-ti-pci-express-5-0-x16-16gb-gddr7-displayport-x-3-v2-1b-hdmi-x-1-as-specified-in-hdmi-2-1b-up-to-4k-480hz-or-8k-120hz-with-dsc-gaming-vrr-hdr-g506t-16v2cbp/',
  },
  {
    boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  },
);
