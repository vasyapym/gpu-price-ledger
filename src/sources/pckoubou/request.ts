import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'pckoubou', market: 'jp-online' },
  {
    mpn: 'DUAL-RTX5060TI-O16G',
    productId: '1141787',
    url: 'https://www.pc-koubou.jp/products/detail.php?product_id=1141787',
  },
  {
    boardSlug: 'asus-dual-rtx5060ti-o16g',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  },
);

export const RTX5070_REQUEST = productRequest(
  { key: 'pckoubou', market: 'jp-online' },
  {
    mpn: 'DUAL-RTX5070-12G',
    productId: '1277355',
    url: 'https://www.pc-koubou.jp/products/detail.php?product_id=1277355',
  },
  {
    boardSlug: 'asus-dual-rtx5070-12g',
    configSlug: 'rtx-5070-12gb-gddr7-desktop',
  },
);
