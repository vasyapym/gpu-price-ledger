import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { ingestSyntheticFeed } from '../src/domain/ingest.js';
import { createHttpApp } from '../src/http.js';
import { ensureLocalDb } from './lib/embedded-db.js';
import { ingestWatchlistFixtures } from './lib/watchlist-ingest.js';

const migrationsDir = path.resolve('db/migrations');
const evidenceDir = path.resolve('.local/evidence');
const port = Number(process.env.PORT ?? '3000');

const localDb = await ensureLocalDb();
const db = createDb(localDb.url);
let app: Awaited<ReturnType<typeof createHttpApp>> | null = null;

try {
  await migrateToLatest(db, migrationsDir);
  if (process.env.LOAD_SYNTHETIC === '1') {
    const catalog = JSON.parse(await readFile(path.resolve('fixtures/synthetic/step2/catalog.json'), 'utf8')) as unknown;
    await seedCatalog(db, catalog as never);
    const raw = await readFile(path.resolve('fixtures/synthetic/step2/feed.json'));
    await ingestSyntheticFeed(db, JSON.parse(raw.toString('utf8')) as never, { rawBytes: raw, evidenceDir });
  } else {
    await ingestWatchlistFixtures(db, evidenceDir);
  }
  app = await createHttpApp(db);
  await app.listen(port, '127.0.0.1');
  console.log(`GPU Price Ledger listening on http://127.0.0.1:${port}`);
} catch (error) {
  console.error(error);
  if (app) await app.close();
  await closeDb(db);
  await localDb.stop();
  process.exit(1);
}

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  if (app) await app.close();
  await closeDb(db);
  await localDb.stop();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
