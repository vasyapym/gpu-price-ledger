import type { SourceScope } from '../../domain/adapter.js';
import { productRequest } from '../define.js';

export const REVIEWED_REQUEST = productRequest(
  { key: 'kns', market: 'ru-moscow' },
  {
    mpn: 'DUAL-RTX5060TI-O16G',
    productId: '758716',
    url: 'https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/',
  },
  {
    boardSlug: 'asus-dual-rtx5060ti-o16g',
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  },
);

export const REVIEWED_SCOPE: SourceScope = {
  sourceKey: 'kns',
  country: 'RU',
  region: 'Москва',
  locale: 'ru-RU',
  channel: 'web',
  assortment: 'watchlist:rtx-5060-ti-16gb',
  boundaryVersion: 2,
  timezone: 'Europe/Moscow',
};
