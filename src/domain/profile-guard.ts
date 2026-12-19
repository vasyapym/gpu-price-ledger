import { sql } from 'kysely';
import type { Db } from '../db.js';

/** Replaceable guard used by the read-only live serve path; daily-ledger can supply durable identity. */
export interface DatabaseProfileGuard {
  assertOperationalDatabase(db: Db): Promise<void>;
}

export const SYNTHETIC_FIXTURE_SOURCE_KEY = 'demo-mall';

export function createInitialDatabaseProfileGuard(): DatabaseProfileGuard {
  return {
    async assertOperationalDatabase(db: Db): Promise<void> {
      const schemaRow = await sql<{ initialized: boolean }>`
        select
          to_regclass('public.schema_migrations') is not null
          and to_regclass('public.market') is not null
          and to_regclass('public.source') is not null
          and to_regclass('public.scope') is not null
          and to_regclass('public.publication') is not null
          and to_regclass('public.interpretation') is not null
          and to_regclass('public.observation') is not null
          as initialized
      `.execute(db);
      if (schemaRow.rows[0]?.initialized !== true) {
        throw new Error('Operational database is not initialized (schema missing); run migrations first.');
      }
      const migrationsRow = await sql<{ count: number }>`
        select count(*)::int as count from schema_migrations
      `.execute(db);
      if (Number(migrationsRow.rows[0]?.count ?? 0) === 0) {
        throw new Error('Operational database is not initialized (no migrations applied); run migrations first.');
      }
      const fixtureSource = await db
        .selectFrom('source')
        .select('key')
        .where('key', '=', SYNTHETIC_FIXTURE_SOURCE_KEY)
        .executeTakeFirst();
      if (fixtureSource) {
        throw new Error(
          `Refusing to treat database as operational: synthetic fixture source '${SYNTHETIC_FIXTURE_SOURCE_KEY}' is present.`,
        );
      }
    },
  };
}
