import {
  PublicSheetDeliveryError,
  syncPublishedPortfolioSheet,
} from './lib/public-sheet-sync.js';

if (process.argv.length !== 2) throw new Error('page:sync takes no arguments');

try {
  const outcome = await syncPublishedPortfolioSheet();
  console.log(`public price sheet sync: ${outcome}`);
  if (outcome === 'failed') process.exitCode = 1;
} catch (error) {
  if (error instanceof PublicSheetDeliveryError) {
    console.error(`page:sync failed: ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
