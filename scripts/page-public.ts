import { mkdir, writeFile } from 'node:fs/promises';
import { renderLivePublicSheet } from '../src/public-page/live-export.js';

if (process.argv.length !== 2) throw new Error('page:public takes no arguments');
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error('DATABASE_URL is required for page:public');
const { document, asOf, offers } = await renderLivePublicSheet(databaseUrl);
const directory = new URL('../.local/public-page/', import.meta.url);
const output = new URL('index.html', directory);
await mkdir(directory, { recursive: true });
await writeFile(output, document, 'utf8');
console.log(`.local/public-page/index.html (${offers} published offers; asOf ${asOf})`);
