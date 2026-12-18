import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { ingestSyntheticFeed } from '../src/domain/ingest.js';

const command = process.argv[2];
if (command !== 'migrate' && command !== 'ingest') {
  console.error('usage: tsx scripts/cli.ts migrate|ingest');
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required for scripts/cli.ts (use npm run demo for embedded PostgreSQL)');
  process.exit(2);
}

const db = createDb(databaseUrl);
try {
  if (command === 'migrate') {
    const applied = await migrateToLatest(db, path.resolve('db/migrations'));
    console.log(JSON.stringify({ migrationsApplied: applied }));
  } else {
    const catalog = JSON.parse(await readFile(path.resolve('fixtures/synthetic/step2/catalog.json'), 'utf8')) as unknown;
    await seedCatalog(db, catalog as never);
    const raw = await readFile(path.resolve('fixtures/synthetic/step2/feed.json'));
    const feed = JSON.parse(raw.toString('utf8')) as unknown;
    const result = await ingestSyntheticFeed(db, feed as never, {
      rawBytes: raw,
      evidenceDir: path.resolve('.local/evidence'),
    });
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  await closeDb(db);
}
