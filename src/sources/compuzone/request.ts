import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'compuzone', market: 'kr-online' },
  {
    mpn: 'DUAL-RTX5060TI-O16G',
    productId: '1272554',
    url: 'https://www.compuzone.co.kr/product/product_detail.htm?ProductNo=1272554',
  },
  {
    boardSlug: 'asus-dual-rtx5060ti-o16g',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  },
);

export const RTX5070_REQUEST = productRequest(
  { key: 'compuzone', market: 'kr-online' },
  {
    mpn: 'DUAL-RTX5070-O12G',
    productId: '1253185',
    url: 'https://www.compuzone.co.kr/product/product_detail.htm?ProductNo=1253185',
  },
  {
    boardSlug: 'asus-dual-rtx5070-o12g',
    configSlug: 'rtx-5070-12gb-gddr7-desktop',
  },
);
