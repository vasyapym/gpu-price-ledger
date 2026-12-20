import { mkdir, writeFile } from 'node:fs/promises';
import { manualEdition } from '../src/public-page/edition.js';
import { renderPriceSheet } from '../src/public-page/render.js';

if (process.argv.length !== 2) throw new Error('page:manual takes no arguments');

const directory = new URL('../.local/public-page/', import.meta.url);
const output = new URL('index.html', directory);
const document = renderPriceSheet(manualEdition);
await mkdir(directory, { recursive: true });
await writeFile(output, document, 'utf8');
console.log('.local/public-page/index.html');
