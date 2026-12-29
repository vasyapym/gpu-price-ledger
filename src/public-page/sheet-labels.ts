import { boards } from './catalog.js';
import type { BoardIdentity, MarketIdentityFacts, PublicTaxLane } from './market-projection.js';

export interface BoardLabel {
  readonly model: string;
  readonly memory: string;
  readonly version: string;
  readonly mpn: string;
}

/** Editorial typography for the reviewed manufacturer part numbers, not a product matcher. */
const usLabels = new Map<string, Pick<BoardLabel, 'model' | 'version'>>([
  ['G506T-16V2CBP', { model: 'GeForce RTX 5060 Ti', version: 'MSI VENTUS 2X OC BLACK PLUS' }],
  ['VCG50608DFXPB1-O', { model: 'GeForce RTX 5060', version: 'PNY OC Dual Fan' }],
  ['PRIME-RTX5060-O8G', { model: 'GeForce RTX 5060', version: 'ASUS PRIME OC Edition' }],
]);

export function boardLabel(board: BoardIdentity, market: MarketIdentityFacts): BoardLabel {
  const russian = market.key === 'ru-moscow';
  const editorial = russian
    ? boards.find((item) => item.boardSlug === board.slug && item.configSlug === board.configSlug)
    : usLabels.get(board.displayMpn);
  const config = board.config;
  const unit = config.vramMiB % 1024 === 0
    ? `${config.vramMiB / 1024} ${russian ? 'ГБ' : 'GB'}`
    : `${config.vramMiB} ${russian ? 'МБ' : 'MB'}`;
  const memoryType = /^gddr[0-9]+[a-z]*$/i.test(config.memoryType)
    ? config.memoryType.toUpperCase()
    : config.memoryType;
  return {
    model: editorial?.model ?? config.model,
    memory: `${unit} · ${memoryType}`,
    version: editorial?.version ?? [board.brand, board.variant].filter(Boolean).join(' '),
    mpn: board.displayMpn,
  };
}

interface SheetCopy {
  readonly language: 'en' | 'ru';
  readonly asOf: string;
  readonly checked: string;
  readonly seller: string;
  readonly shipping: string;
  readonly shippingUnknown: string;
  readonly noPrice: string;
  readonly empty: string;
  readonly product: string;
  readonly taxes: Readonly<Record<PublicTaxLane, string>>;
}

export const copy = {
  'us-online': {
    language: 'en',
    asOf: 'As of',
    checked: 'Checked',
    seller: 'Sold by',
    shipping: 'Shipping',
    shippingUnknown: 'Shipping unknown',
    noPrice: 'No price',
    empty: 'No verified prices in this edition.',
    product: 'View product',
    taxes: { included: 'Tax included', excluded: 'Tax excluded', unknown: 'Tax treatment unknown' },
  },
  'ru-moscow': {
    language: 'ru',
    asOf: 'Данные на',
    checked: 'Проверено',
    seller: 'Продавец:',
    shipping: 'Доставка',
    shippingUnknown: 'Стоимость доставки неизвестна',
    noPrice: 'Нет цены',
    empty: 'На эту дату нет цен для сравнения.',
    product: 'Открыть страницу товара',
    taxes: { included: 'Налог включён', excluded: 'Налог не включён', unknown: 'Неизвестно, включён ли налог' },
  },
  'tw-online': {
    language: 'en',
    asOf: 'As of',
    checked: 'Checked',
    seller: 'Sold by',
    shipping: 'Shipping',
    shippingUnknown: 'Shipping unknown',
    noPrice: 'No price',
    empty: 'No verified prices in this edition.',
    product: 'View product',
    taxes: { included: 'Tax included', excluded: 'Tax excluded', unknown: 'Tax treatment unknown' },
  },
  'kr-online': {
    language: 'en',
    asOf: 'As of',
    checked: 'Checked',
    seller: 'Sold by',
    shipping: 'Shipping',
    shippingUnknown: 'Shipping unknown',
    noPrice: 'No price',
    empty: 'No verified prices in this edition.',
    product: 'View product',
    taxes: { included: 'Tax included', excluded: 'Tax excluded', unknown: 'Tax treatment unknown' },
  },
  'jp-online': {
    language: 'en',
    asOf: 'As of',
    checked: 'Checked',
    seller: 'Sold by',
    shipping: 'Shipping',
    shippingUnknown: 'Shipping unknown',
    noPrice: 'No price',
    empty: 'No verified prices in this edition.',
    product: 'View product',
    taxes: { included: 'Tax included', excluded: 'Tax excluded', unknown: 'Tax treatment unknown' },
  },
} as const satisfies Record<MarketIdentityFacts['key'], SheetCopy>;
