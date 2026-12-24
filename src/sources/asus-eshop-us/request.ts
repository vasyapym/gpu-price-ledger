import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'asus-eshop-us', market: 'us-online' },
  {
    mpn: 'PRIME-RTX5060-O8G',
    productId: '38884',
    url: 'https://eshop.asus.com/us/90yv0n10-mvaa00-asus-prime-geforce-rtxtm-5060-8gb-gddr7-oc-edition.html',
  },
  {
    boardSlug: 'asus-prime-rtx-5060-8gb-oc',
    configSlug: 'rtx-5060-8gb-gddr7-desktop',
  },
);
