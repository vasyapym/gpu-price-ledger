import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { getLedgerIdentity } from '../src/domain/profile-guard.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runMigrateCli(databaseUrl?: string, extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      ...extraEnv,
    };
    if (databaseUrl !== undefined) env['DATABASE_URL'] = databaseUrl;
    assert.equal(Object.hasOwn(env, 'DATABASE_URL'), databaseUrl !== undefined);
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/cli.ts', 'migrate'], {
      cwd: path.resolve('.'),
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

test('operational migrate CLI applies the four supported migrations, is idempotent, and compares to disk', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    const diskMigrations = (await readdir(path.resolve('db/migrations')))
      .filter((file) => file.endsWith('.sql'))
      .sort();
    const fresh = await runMigrateCli(target.url);
    assert.equal(fresh.exitCode, 0, fresh.stderr);
    const freshPayload = JSON.parse(fresh.stdout) as { migrationsApplied: string[] };
    assert.deepEqual(freshPayload.migrationsApplied, diskMigrations);
    assert.deepEqual(freshPayload.migrationsApplied, [
      '0001_init.sql',
      '0002_daily_ledger.sql',
      '0003_live_watchlist.sql',
      '0004_source_release.sql',
    ]);

    const rows = await sql<{ filename: string }>`
      select filename from schema_migrations order by filename
    `.execute(db);
    assert.deepEqual(rows.rows.map((row) => row.filename), [
      '0001_init.sql',
      '0002_daily_ledger.sql',
      '0003_live_watchlist.sql',
      '0004_source_release.sql',
    ]);
    const identity = await getLedgerIdentity(db);
    assert.equal(identity.profile, 'unclassified');
    assert.equal(identity.schemaContract, 2);

    const repeat = await runMigrateCli(target.url);
    assert.equal(repeat.exitCode, 0, repeat.stderr);
    assert.deepEqual((JSON.parse(repeat.stdout) as { migrationsApplied: string[] }).migrationsApplied, []);
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('operational migrate CLI upgrades an existing 0001/0002 database with only 0003 and 0004', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    const initSql = await readFile(path.resolve('db/migrations/0001_init.sql'), 'utf8');
    const dailySql = await readFile(path.resolve('db/migrations/0002_daily_ledger.sql'), 'utf8');
    await sql`create table schema_migrations (filename text primary key, applied_at timestamptz not null default now())`.execute(db);
    await sql.raw(initSql).execute(db);
    await sql`insert into schema_migrations(filename) values ('0001_init.sql')`.execute(db);
    await sql.raw(dailySql).execute(db);
    await sql`insert into schema_migrations(filename) values ('0002_daily_ledger.sql')`.execute(db);

    const upgrade = await runMigrateCli(target.url);
    assert.equal(upgrade.exitCode, 0, upgrade.stderr);
    assert.deepEqual((JSON.parse(upgrade.stdout) as { migrationsApplied: string[] }).migrationsApplied, [
      '0003_live_watchlist.sql',
      '0004_source_release.sql',
    ]);
    const applied = await sql<{ filename: string }>`select filename from schema_migrations order by filename`.execute(db);
    assert.deepEqual(applied.rows.map((row) => row.filename), [
      '0001_init.sql',
      '0002_daily_ledger.sql',
      '0003_live_watchlist.sql',
      '0004_source_release.sql',
    ]);
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('operational migrate CLI refuses unknown applied migrations and unrecognized populated schemas', async () => {
  const unknownTarget = await createFixtureDatabase();
  const unknownDb = createDb(unknownTarget.url);
  try {
    await migrateToLatest(unknownDb, path.resolve('db/migrations'));
    await sql`insert into schema_migrations(filename) values ('9999_unknown.sql')`.execute(unknownDb);
    const refused = await runMigrateCli(unknownTarget.url);
    assert.equal(refused.exitCode, 4);
    assert.equal((JSON.parse(refused.stderr) as { code: string }).code, 'CONFIG_DRIFT');
    const applied = await sql<{ filename: string }>`select filename from schema_migrations order by filename`.execute(unknownDb);
    assert.ok(applied.rows.some((row) => row.filename === '9999_unknown.sql'));
  } finally {
    await closeDb(unknownDb);
    await unknownTarget.stop();
  }

  const populatedTarget = await createFixtureDatabase();
  const populatedDb = createDb(populatedTarget.url);
  try {
    await sql`create table unrecognized_public_table (id int primary key)`.execute(populatedDb);
    const refused = await runMigrateCli(populatedTarget.url);
    assert.equal(refused.exitCode, 4);
    assert.equal((JSON.parse(refused.stderr) as { code: string }).code, 'CONFIG_DRIFT');
    const migrationsTable = await sql<{ present: boolean }>`
      select to_regclass('public.schema_migrations') is not null as present
    `.execute(populatedDb);
    assert.equal(migrationsTable.rows[0]?.present, false);
  } finally {
    await closeDb(populatedDb);
    await populatedTarget.stop();
  }
});

test('operational migrate CLI reports missing URL (2) and busy writer (3) without leaking a URL', async () => {
  const missing = await runMigrateCli();
  assert.equal(missing.exitCode, 2);
  assert.match(missing.stderr, /DATABASE_URL is required/);
  assert.doesNotMatch(missing.stderr, /postgres:\/\//);

  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: false, verifyClock: false },
      async () => {
        const heldBusy = await runMigrateCli(target.url);
        assert.equal(heldBusy.exitCode, 3);
        assert.equal((JSON.parse(heldBusy.stderr) as { code: string }).code, 'BUSY');
        return 'held';
      },
    );
    assert.equal(opened.busy, false);
    const migrationsTable = await sql<{ present: boolean }>`
      select to_regclass('public.schema_migrations') is not null as present
    `.execute(db);
    assert.equal(migrationsTable.rows[0]?.present, false);
  } finally {
    await closeDb(db);
    await target.stop();
  }
});
