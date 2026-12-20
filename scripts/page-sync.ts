import { resolveReviewedMarketKey } from '../src/domain/reviewed-config.js';
import {
  PublicSheetDeliveryError,
  syncPublishedPortfolioSheet,
} from './lib/public-sheet-sync.js';

if (process.argv.length !== 2) throw new Error('page:sync takes no arguments');
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error('DATABASE_URL is required for page:sync');
const marketKey = resolveReviewedMarketKey(process.env.GPU_LEDGER_MARKET);

try {
  const outcome = await syncPublishedPortfolioSheet(databaseUrl, { marketKey });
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
