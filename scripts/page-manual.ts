import { mkdir, writeFile } from 'node:fs/promises';
import { manualEdition } from '../src/public-page/edition.js';
import { renderManualPriceSheet } from '../src/public-page/two-market-sheet.js';

if (process.argv.length !== 2) throw new Error('page:manual takes no arguments');
const directory = new URL('../.local/public-page/', import.meta.url);
const output = new URL('manual.html', directory);
const document = renderManualPriceSheet(manualEdition);
await mkdir(directory, { recursive: true });
await writeFile(output, document, 'utf8');
console.log('.local/public-page/manual.html');
