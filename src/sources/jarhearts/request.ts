import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'jarhearts', market: 'us-online' },
  {
    mpn: 'PRIME-RTX5060-O8G',
    productId: '199291057869',
    url: 'https://jarhearts.com/products/asus-prime-rtx5060-o8g-geforce-rtx-5060-8gb-oc-graphics-card/',
  },
  {
    boardSlug: 'asus-prime-rtx-5060-8gb-oc',
    configSlug: 'rtx-5060-8gb-gddr7-desktop',
  },
);

export const RTX5070_REQUEST = productRequest(
  { key: 'jarhearts', market: 'us-online' },
  {
    mpn: 'PRIME-RTX5070-O12G',
    productId: '197105870406',
    url: 'https://jarhearts.com/products/asus-prime-geforce-rtx-5070-oc-edition-12gb-gddr7-graphics-card-black/',
  },
  {
    boardSlug: 'asus-prime-rtx5070-o12g',
    configSlug: 'rtx-5070-12gb-gddr7-desktop',
  },
);
