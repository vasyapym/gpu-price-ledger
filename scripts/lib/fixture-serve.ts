import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { closeDb, createDb, type Db } from '../../src/db.js';
import { migrateFixtureDatabase } from '../../src/domain/profile-guard.js';
import { seedCatalog } from '../../src/domain/catalog.js';
import { ingestSyntheticFeed } from '../../src/domain/ingest.js';
import type { ReadContext } from '../../src/domain/read-context.js';
import { FIXTURE_READ_PROFILE } from '../../src/domain/operation-coverage.js';
import { createHttpApp } from '../../src/http.js';
import { createFixtureDatabase, type DatabaseTarget } from './embedded-db.js';
import { resolveSyntheticFixtureReadContext } from './fixture-time.js';

export interface FixtureServeOptions {
  evidenceDir: string;
  marketKey?: string;
  /** Retained option; the synthetic seed is now the only fixture path. */
  loadSynthetic?: boolean;
  migrationsDir?: string;
  catalogPath?: string;
  feedPath?: string;
}

export interface FixtureServeHandle {
  db: Db;
  target: DatabaseTarget;
  readContext: ReadContext;
  app: INestApplication;
  close: () => Promise<void>;
}

/** Shared composition for the default fixture serve entry point (disposable DB + synthetic seed). */
export async function createFixtureServeApp(options: FixtureServeOptions): Promise<FixtureServeHandle> {
  const migrationsDir = options.migrationsDir ?? path.resolve('db/migrations');
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  let app: INestApplication | null = null;
  try {
    await migrateFixtureDatabase(db, migrationsDir);
    const feedPath = options.feedPath ?? path.resolve('fixtures/synthetic/step2/feed.json');
    const catalogPath = options.catalogPath ?? path.resolve('fixtures/synthetic/step2/catalog.json');
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as unknown;
    await seedCatalog(db, catalog as never);
    const raw = await readFile(feedPath);
    const feed = JSON.parse(raw.toString('utf8')) as { verifiedAt?: unknown };
    const readContext = resolveSyntheticFixtureReadContext(feed);
    await ingestSyntheticFeed(db, feed as never, { rawBytes: raw, evidenceDir: options.evidenceDir });
    app = await createHttpApp(db, {
      readContextResolver: () => readContext,
      ledgerProfile: FIXTURE_READ_PROFILE,
      marketKey: options.marketKey ?? 'ru-moscow',
    });
    return {
      db,
      target,
      readContext,
      app,
      close: async () => {
        await app?.close();
        await closeDb(db);
        await target.stop();
      },
    };
  } catch (error) {
    if (app) await app.close();
    await closeDb(db);
    await target.stop();
    throw error;
  }
}
