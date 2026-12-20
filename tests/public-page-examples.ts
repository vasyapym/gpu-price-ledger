import { boards, market, type Board, type Store } from '../src/public-page/catalog.ts';
import type { BoardSection, HistoricalEdition, PublishedGroup, PublishedOffer } from '../src/public-page/edition.ts';

// In-memory typography examples only. Invented offers, sellers, routes and clocks.
// Not an exporter input, saved-source sample or assertion about any real store.
const [first, second, third] = boards;

type Key = Store['key'];
type Tax = PublishedGroup['tax'];

function offer(board: Board, key: Key, minor: string, serial: number, options: {
  tax?: Tax;
  shipping?: string | null;
  seller?: { key: string; name: string };
  currency?: string;
  verifiedAt?: string;
} = {}): PublishedOffer {
  const currency = options.currency ?? 'RUB';
  const shipping = options.shipping ?? null;
  return {
    store: { key },
    seller: options.seller ?? { key, name: key === 'regard' ? 'Regard' : 'Citilink' },
    marketKey: market.key,
    config: { slug: board.configSlug },
    board: { slug: board.boardSlug },
    match: 'board',
    url: `https://www.${key}.ru/product/fictional-layout-study-${serial}/`,
    price: { minor, currency, tax: options.tax ?? 'unknown' },
    shipping: shipping === null ? null : { minor: shipping, currency },
    verifiedAt: options.verifiedAt ?? '2024-02-15T19:07:00.000Z',
  };
}

function group(firstOffer: PublishedOffer, ...remaining: PublishedOffer[]): PublishedGroup {
  return {
    currency: firstOffer.price.currency, tax: firstOffer.price.tax, condition: 'new', terms: 'regular',
    offers: [firstOffer, ...remaining],
  };
}

function section(board: Board, ...groups: PublishedGroup[]): BoardSection {
  return {
    scope: { comparisonLevel: 'board', configSlug: board.configSlug, boardSlug: board.boardSlug },
    groups,
  };
}

function historical(...sections: BoardSection[]): HistoricalEdition {
  return {
    kind: 'historical', marketKey: 'ru-moscow',
    asOf: '2024-02-15T21:20:00.000Z',
    generatedAt: '2024-02-16T01:35:00.000Z',
    sections,
  };
}

const outsideSeller = {
  key: 'fictional-seller-typesetting',
  name: 'Вымышленная мастерская «Северный полюс» — подразделение компьютерных комплектующих и систем воздушного охлаждения',
};

export const partial = historical(
  section(second, group(offer(second, 'regard', '6543207', 21, { seller: outsideSeller, shipping: '0' }))),
  section(first, group(
    offer(first, 'regard', '2850000', 11),
    offer(first, 'citilink', '2937500', 12, { shipping: '34900', verifiedAt: '2024-02-15T16:18:00.000Z' }),
  )),
);

export const full = historical(
  section(third, group(
    offer(third, 'citilink', '10849035', 31, { tax: 'included', shipping: '0' }),
    offer(third, 'regard', '10900000', 32, { tax: 'included', shipping: '25000' }),
  )),
  section(first, group(
    offer(first, 'regard', '2827500', 41, { shipping: '12550' }),
    offer(first, 'citilink', '2863070', 42),
  )),
  section(second, group(
    offer(second, 'citilink', '6190000', 51, { tax: 'included', verifiedAt: '2024-02-15T12:11:00.000Z' }),
    offer(second, 'regard', '6239900', 52, { tax: 'included', shipping: '0' }),
  )),
);

export const lanes = historical(
  section(first,
    group(
      offer(first, 'citilink', '2412301', 61, { tax: 'included', seller: outsideSeller }),
      offer(first, 'citilink', '2499900', 62, { tax: 'included', seller: outsideSeller, shipping: '0' }),
    ),
    group(offer(first, 'regard', '2200000', 63, { tax: 'excluded', shipping: '49999' })),
    group(offer(first, 'regard', '34567', 64, { currency: 'USD' })),
  ),
  section(second, group(
    offer(second, 'citilink', '5530000', 71, { seller: { key: 'fictional-1', name: 'Одинаковое вымышленное имя' } }),
    offer(second, 'regard', '5600000', 72),
    offer(second, 'citilink', '5611100', 73, { seller: { key: 'fictional-2', name: 'Одинаковое вымышленное имя' } }),
  )),
  section(third, group(offer(third, 'regard', '12345678', 81, { seller: outsideSeller }))),
);

export const noEligible = historical(section(first));

/** One unusually wide but exactly representable price, a seller whose translated
 * name has no easy break, and shipping in a different native currency. */
const wideOffer = offer(third, 'citilink', '12345678901234567', 91, {
  seller: {
    key: 'fictional-unbroken-name',
    name: 'ВымышленныйМежрегиональныйПоставщикКомпьютерныхКомпонентов',
  },
});

export const stress = historical(
  section(third, group({ ...wideOffer, shipping: { minor: '12345', currency: 'EUR' } })),
);

export const examples = { partial, full, lanes, noEligible, stress } as const;
