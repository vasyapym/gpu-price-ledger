import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'pcnation', market: 'us-online' },
  {
    mpn: 'PRIME-RTX5060-O8G',
    productId: 'PNA10NT23',
    url: 'https://www.pcnation.com/asus-prime-rtx5060-o8g-us6794',
  },
  {
    boardSlug: 'asus-prime-rtx-5060-8gb-oc',
    configSlug: 'rtx-5060-8gb-gddr7-desktop',
  },
);

export const RTX5070_REQUEST = productRequest(
  { key: 'pcnation', market: 'us-online' },
  {
    mpn: 'PRIME-RTX5070-O12G',
    productId: 'PNA10MW4U',
    url: 'https://www.pcnation.com/asus-prime-rtx5070-o12g-sm3569',
  },
  {
    boardSlug: 'asus-prime-rtx5070-o12g',
    configSlug: 'rtx-5070-12gb-gddr7-desktop',
  },
);
