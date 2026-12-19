import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { ingestSyntheticFeed } from '../src/domain/ingest.js';
import { createFixtureDatabase } from './lib/embedded-db.js';

const command = process.argv[2];
if (command !== 'migrate' && command !== 'ingest') {
  console.error('usage: tsx scripts/cli.ts migrate|ingest');
  process.exit(2);
}

if (command === 'migrate') {
  const explicitUrl = process.env.DATABASE_URL;
  if (!explicitUrl || explicitUrl.trim().length === 0) {
    console.error('DATABASE_URL is required for migrate (explicit external target)');
    process.exit(2);
  }
  const db = createDb(explicitUrl);
  try {
    const applied = await migrateToLatest(db, path.resolve('db/migrations'));
    console.log(JSON.stringify({ migrationsApplied: applied }));
  } finally {
    await closeDb(db);
  }
} else {
  // Synthetic fixture ingest ONLY ever runs on a disposable embedded database, ignoring DATABASE_URL.
  const fixtureDb = await createFixtureDatabase();
  const db = createDb(fixtureDb.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const catalog = JSON.parse(await readFile(path.resolve('fixtures/synthetic/step2/catalog.json'), 'utf8')) as unknown;
    await seedCatalog(db, catalog as never);
    const raw = await readFile(path.resolve('fixtures/synthetic/step2/feed.json'));
    const feed = JSON.parse(raw.toString('utf8')) as unknown;
    const result = await ingestSyntheticFeed(db, feed as never, {
      rawBytes: raw,
      evidenceDir: path.resolve('.local/evidence'),
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closeDb(db);
    await fixtureDb.stop();
  }
}
