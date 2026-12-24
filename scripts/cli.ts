import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { seedCatalog } from '../src/domain/catalog.js';
import { DailyError } from '../src/domain/errors.js';
import { ingestSyntheticFeed } from '../src/domain/ingest.js';
import { LEDGER_SCHEMA_CONTRACT, V1_LEDGER, migrateFixtureDatabase } from '../src/domain/profile-guard.js';
import { ClockSkewError, SessionError, runWithWriterSession } from '../src/domain/writer-session.js';
import { createFixtureDatabase, createOperationalDatabase } from './lib/embedded-db.js';

const SUPPORTED_MIGRATIONS = new Set([
  '0001_init.sql',
  '0002_daily_ledger.sql',
  '0003_live_watchlist.sql',
  '0004_source_release.sql',
]);

async function runOperationalMigrate(url: string, migrationsDir: string): Promise<string[]> {
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    if (!SUPPORTED_MIGRATIONS.has(file)) {
      throw new DailyError('CONFIG_DRIFT', `unknown migration filename: ${file}`);
    }
  }
  const opened = await runWithWriterSession(
    url,
    { requireSchema: false, verifyClock: false, queryTimeoutMs: null },
    async (session) => {
      const db = session.db;
      const migrationsTable = await sql<{ present: boolean }>`
        select to_regclass('public.schema_migrations') is not null as present
      `.execute(db);
      if (migrationsTable.rows[0]?.present !== true) {
        const tables = await sql<{ count: number }>`
          select count(*)::int as count from pg_tables
          where schemaname = 'public' and tablename <> 'schema_migrations'
        `.execute(db);
        if (Number(tables.rows[0]?.count ?? 0) > 0) {
          throw new DailyError('CONFIG_DRIFT', 'refusing to adopt an unrecognized populated public schema');
        }
      } else {
        const applied = await sql<{ filename: string }>`select filename from schema_migrations`.execute(db);
        for (const row of applied.rows) {
          if (!SUPPORTED_MIGRATIONS.has(row.filename)) {
            throw new DailyError('CONFIG_DRIFT', `unknown applied migration: ${row.filename}`);
          }
        }
      }
      const identity = await sql<{ present: boolean }>`
        select to_regclass('public.ledger_identity') is not null as present
      `.execute(db);
      if (identity.rows[0]?.present === true) {
        const rows = await sql<{ contract: number; profile: string }>`
          select schema_contract as contract, profile from ledger_identity where singleton
        `.execute(db);
        const row = rows.rows[0];
        const contract = Number(row?.contract);
        if (contract === 1 && row?.profile !== 'unclassified') {
          throw new DailyError('CONFIG_DRIFT', V1_LEDGER);
        }
        if (contract !== 1 && contract !== LEDGER_SCHEMA_CONTRACT) {
          throw new DailyError('CONFIG_DRIFT', 'future or unsupported ledger schema contract');
        }
      }
      return migrateToLatest(db, migrationsDir);
    },
  );
  if (opened.busy) throw new DailyError('BUSY', 'writer lock is busy');
  return opened.value;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'migrate' && command !== 'ingest') {
    console.error('usage: tsx scripts/cli.ts migrate|ingest');
    process.exitCode = 2;
    return;
  }

  try {
    if (command === 'migrate') {
      const explicitUrl = process.env.DATABASE_URL;
      if (!explicitUrl || explicitUrl.trim().length === 0) {
        console.error('DATABASE_URL is required for migrate (explicit external target)');
        process.exitCode = 2;
        return;
      }
      const target = createOperationalDatabase(explicitUrl);
      const applied = await runOperationalMigrate(target.url, path.resolve('db/migrations'));
      console.log(JSON.stringify({ migrationsApplied: applied }));
    } else {
      // Synthetic fixture ingest ONLY ever runs on a disposable embedded database, ignoring DATABASE_URL.
      const fixtureDb = await createFixtureDatabase();
      const db = createDb(fixtureDb.url);
      try {
        await migrateFixtureDatabase(db, path.resolve('db/migrations'));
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
  } catch (error) {
    if (error instanceof SessionError) {
      console.error(JSON.stringify({ status: 'indeterminate', code: error.kind === 'owner_lost' ? 'SESSION_LOST' : 'COMMIT_UNKNOWN', message: error.message }));
      process.exitCode = 6;
      return;
    }
    if (error instanceof ClockSkewError) {
      console.error(JSON.stringify({ status: 'refused', code: 'CLOCK_SKEW', message: error.message }));
      process.exitCode = 4;
      return;
    }
    if (error instanceof DailyError) {
      console.error(JSON.stringify({ status: 'error', code: error.code, message: error.message }));
      process.exitCode = error.code === 'BUSY' ? 3 : 4;
      return;
    }
    console.error(JSON.stringify({ status: 'error', code: 'INTERNAL_ERROR', message: 'migration failed' }));
    process.exitCode = 6;
  }
}

await main();
