import { mkdir, writeFile } from 'node:fs/promises';
import { marketDatabaseUrlsFromEnv } from '../src/markets.js';
import { PublicSheetDeliveryError, renderCombinedSheet } from '../src/public-page/combined-sheet.js';
import { productionPublicSheetMode } from '../src/public-page/production-sheet.js';

if (process.argv.length !== 2) throw new Error('page:public takes no arguments');
const mode = productionPublicSheetMode();
try {
  const { document, asOf, offers } = await renderCombinedSheet({
    databaseUrls: marketDatabaseUrlsFromEnv(process.env),
    includeManualOffers: mode.includeManualOffers === true,
    render: mode.render,
  });
  const directory = new URL('../.local/public-page/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('index.html', directory), document, 'utf8');
  console.log(`.local/public-page/index.html (${offers} published offers; latest edition ${asOf})`);
} catch (error) {
  if (!(error instanceof PublicSheetDeliveryError)) throw error;
  console.error(`page:public failed: ${error.message}`);
  process.exitCode = 1;
}
