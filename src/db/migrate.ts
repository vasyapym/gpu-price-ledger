import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import type { Db } from '../db.js';

export async function migrateToLatest(db: Db, migrationsDir: string): Promise<string[]> {
  await sql`
    create table if not exists schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )
  `.execute(db);

  const appliedRows = await sql<{ filename: string }>`select filename from schema_migrations`.execute(db);
  const applied = new Set(appliedRows.rows.map((row) => row.filename));
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const migrationSql = await readFile(path.join(migrationsDir, file), 'utf8');
    await db.transaction().execute(async (trx) => {
      await sql.raw(migrationSql).execute(trx);
      await sql`insert into schema_migrations (filename) values (${file})`.execute(trx);
    });
    newlyApplied.push(file);
  }
  return newlyApplied;
}
