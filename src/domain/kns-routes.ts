import type { DailyRequiredRequest, SourceScope } from './adapter.js';

/** Reviewed KNS supplemental route (release ru-r5, deployment ru-moscow-r5). */
export const KNS_URL =
  'https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/';

export const KNS_ORIGIN = 'https://www.kns.ru';

export const KNS_REQUIRED: DailyRequiredRequest = {
  key: 'product:758716',
  url: KNS_URL,
  origin: KNS_ORIGIN,
  productId: '758716',
  mpn: 'DUAL-RTX5060TI-O16G',
  boardSlug: 'asus-dual-rtx5060ti-o16g',
  configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
  sellerKey: 'kns',
  requestContextId: 'kns-ru-moscow-v1',
  purpose: 'product',
};

export const KNS_SCOPE: SourceScope = {
  sourceKey: 'kns',
  country: 'RU',
  region: 'Москва',
  locale: 'ru-RU',
  channel: 'web',
  assortment: 'watchlist:rtx-5060-ti-16gb',
  boundaryVersion: 1,
  timezone: 'Europe/Moscow',
};

export function isReviewedKnsProductUrl(raw: string): boolean {
  return raw === KNS_URL;
}
