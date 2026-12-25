import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { createInitialDatabaseProfileGuard } from '../src/domain/profile-guard.js';
import { resolveReviewedDeploymentSelector } from '../src/domain/reviewed-config.js';
import { loadMarketConfig } from '../src/domain/market-config.js';
import { DailyError } from '../src/domain/errors.js';
import { createLiveReadContext } from '../src/domain/read-context.js';
import { LIVE_READ_PROFILE } from '../src/domain/operation-coverage.js';
import { createHttpApp } from '../src/http.js';
import { createOperationalDatabase } from './lib/embedded-db.js';
import { createFixtureServeApp } from './lib/fixture-serve.js';

const args = process.argv.slice(2);
let live = false;
for (const arg of args) {
  if (arg === '--live') {
    live = true;
  } else {
    console.error('usage: tsx scripts/serve.ts [--live]');
    process.exit(2);
  }
}

const port = Number(process.env.PORT ?? '3000');
const evidenceDir = path.resolve('.local/evidence');

let app: Awaited<ReturnType<typeof createHttpApp>> | null = null;
let cleanup: (() => Promise<void>) | null = null;

try {
  if (live) {
    const selection = resolveReviewedDeploymentSelector({
      market: process.env.GPU_LEDGER_MARKET,
      deployment: process.env.GPU_LEDGER_DEPLOYMENT,
    });
    if (selection.deploymentKey !== selection.marketKey) {
      throw new DailyError(
        'V1_DEPLOYMENT',
        'ru-moscow-r5 is a v1 deployment; KNS is in ru-moscow; use the ledger-v1 tag',
      );
    }
    const config = await loadMarketConfig(selection.marketKey);
    // DATABASE_URL is read only for the explicitly selected live read-only mode.
    const target = createOperationalDatabase(process.env.DATABASE_URL);
    const db = createDb(target.url);
    cleanup = async () => {
      if (app) await app.close();
      await closeDb(db);
      await target.stop();
    };
    app = await createHttpApp(db, {
      profileGuard: createInitialDatabaseProfileGuard(config),
      readContextResolver: () => createLiveReadContext(),
      ledgerProfile: LIVE_READ_PROFILE,
      config,
    });
    await app.listen(port, '127.0.0.1');
    console.log(`GPU Price Ledger (live read-only, real UTC clock) listening on http://127.0.0.1:${port}`);
  } else {
    const handle = await createFixtureServeApp({
      evidenceDir,
      loadSynthetic: process.env.LOAD_SYNTHETIC === '1',
    });
    app = handle.app;
    cleanup = handle.close;
    await app.listen(port, '127.0.0.1');
    console.log(
      `GPU Price Ledger (${handle.readContext.dataMode}, as of ${handle.readContext.asOf.toISOString()}) listening on http://127.0.0.1:${port}`,
    );
  }
} catch {
  // Never print raw driver/connection errors; the failure is controlled and safe.
  console.error(live ? 'GPU Price Ledger live startup failed.' : 'GPU Price Ledger startup failed.');
  try {
    if (cleanup) await cleanup();
    else if (app) await app.close();
  } catch {
    // ignore cleanup failure while reporting startup failure
  }
  process.exit(1);
}

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    if (cleanup) await cleanup();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
