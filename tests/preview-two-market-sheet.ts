import { mkdir, writeFile } from 'node:fs/promises';
import { renderCombinedPriceSheet } from '../src/public-page/two-market-sheet.js';
import {
  asus, beach, eshop, exampleBoard, exampleFacts, exampleLane, exampleMarket, exampleOffer, exampleRow,
  hssl, msi, pny, source, staples, usAsOf, usMarket,
} from './two-market-examples.js';

/** Explicitly local review sheets. No environment-selected destination and no sync import. */
if (process.argv.length !== 2) throw new Error('The presentation preview takes no arguments');
const directory = new URL('../.local/sheet-review/', import.meta.url);
await mkdir(directory, { recursive: true });
const write = async (name: string, facts: ReturnType<typeof exampleFacts>) => {
  const { document } = renderCombinedPriceSheet(facts);
  await writeFile(new URL(name, directory), document, 'utf8');
};
await write('sparse.html', exampleFacts());
const arc = exampleBoard('fixture-arc', 'Example', 'Limited Edition OC', 'B580-1234567890-1234567890-1234567890-1234567890-1234567890', 'Intel Arc B580', 12288);
const shops = Array.from({ length: 6 }, (_, index) => source(`fixture-many-${index}`, index === 0 ? 'A Very Long Independent Graphics Hardware Store Name' : `Example Store ${index + 1}`));
const offers = shops.map((shop, index) => ({
  ...exampleOffer(arc, shop, String(189980 + index * 107), 'excluded'),
  ...(index === 0 ? { seller: { key: 'partner', name: 'Independent Hardware Partners' }, shipping: { minor: '1290', currency: 'USD' }, verifiedAt: '2026-12-20T04:35:00.000Z' } : {}),
}));
const first = offers[0];
if (!first) throw new Error('Missing presentation example');
const gap = source('fixture-gap', 'Example Outlet', false);
const varied = exampleMarket(usMarket, [
  exampleRow(arc, shops, [exampleLane(first, ...offers.slice(1))]),
  exampleRow(msi, [beach, hssl, gap], [exampleLane(exampleOffer(msi, beach, '80005', 'excluded')), exampleLane(exampleOffer(msi, hssl, '79999', 'included'))]),
  exampleRow(pny, [staples], [exampleLane(exampleOffer(pny, staples, '9223372036854775807'))]),
  exampleRow(asus, [{ ...eshop, state: 'tracked-without-eligible-offer' }], []),
], usAsOf);
await write('stress.html', exampleFacts(varied));
const empty = exampleMarket(usMarket, varied.boards.map((row) => exampleRow(row.board, row.sources.map((item) => ({ ...item, state: 'tracked-without-eligible-offer' })), [])), usAsOf);
await write('empty.html', exampleFacts(empty));
console.log('.local/sheet-review/{sparse,stress,empty}.html — synthetic presentation examples only');
