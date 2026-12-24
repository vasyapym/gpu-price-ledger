import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { digestValue } from '../src/domain/canonical-json.ts';
import { DailyError } from '../src/domain/errors.ts';
import {
  LEDGER_SCHEMA_CONTRACT,
  createInitialDatabaseProfileGuard,
  getLedgerIdentity,
} from '../src/domain/profile-guard.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { readCatalogs } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

const V1_MIGRATIONS = ['0001_init.sql', '0002_daily_ledger.sql', '0003_live_watchlist.sql'] as const;

function runMigrateCli(databaseUrl: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/cli.ts', 'migrate'], {
      cwd: path.resolve('.'),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', DATABASE_URL: databaseUrl },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

async function copyV1Migrations(dir: string): Promise<void> {
  for (const name of V1_MIGRATIONS) {
    await writeFile(path.join(dir, name), await readFile(path.resolve('db/migrations', name), 'utf8'));
  }
}

test('source_release stores an append-only contract row', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const release = releasesOf(SOURCES, readCatalogs())[0]!;
    await sql`
      insert into source_release (source_key, release, contract_digest, contract)
      values (${release.key}, ${release.release}, ${release.contractDigest}, ${JSON.stringify(release.contract)}::jsonb)
    `.execute(db);
    const rows = await sql<{ source_key: string; contract_digest: string; contract: unknown; admitted_at: Date }>`
      select source_key, contract_digest, contract, admitted_at from source_release
    `.execute(db);
    assert.equal(rows.rows.length, 1);
    const row = rows.rows[0]!;
    assert.equal(row.source_key, release.key);
    assert.equal(row.contract_digest, release.contractDigest);
    assert.equal(digestValue(row.contract), release.contractDigest);
    assert.ok(row.admitted_at instanceof Date);

    await assert.rejects(
      () => sql`update source_release set contract_digest = ${'f'.repeat(64)}`.execute(db),
      /append-only ledger relation: source_release/,
    );
    await assert.rejects(
      () => sql`delete from source_release`.execute(db),
      /append-only ledger relation: source_release/,
    );
    await assert.rejects(
      () => sql`
        insert into source_release (source_key, release, contract_digest, contract)
        values (${release.key}, ${release.release}, ${release.contractDigest}, ${JSON.stringify(release.contract)}::jsonb)
      `.execute(db),
      /source_release/,
    );
    const contract = JSON.stringify(release.contract);
    for (const [label, query] of [
      ['release 0', sql`insert into source_release (source_key, release, contract_digest, contract) values ('other', 0, ${release.contractDigest}, ${contract}::jsonb)`],
      ['bad digest', sql`insert into source_release (source_key, release, contract_digest, contract) values ('other', 1, 'abc', ${contract}::jsonb)`],
      ['bad slug', sql`insert into source_release (source_key, release, contract_digest, contract) values ('Bad_Key', 1, ${release.contractDigest}, ${contract}::jsonb)`],
      ['non-object contract', sql`insert into source_release (source_key, release, contract_digest, contract) values ('other', 1, ${release.contractDigest}, '"text"'::jsonb)`],
      ['mismatched contract', sql`insert into source_release (source_key, release, contract_digest, contract) values ('other', 1, ${release.contractDigest}, '{"key":"elsewhere","release":"1"}'::jsonb)`],
    ] as const) {
      await assert.rejects(() => query.execute(db), /source_release/, label);
    }
  } finally {
    await closeDb(db);
    await target.stop();
  }
});

test('a classified v1 database is refused by migrate, direct migration, identity and the operational guard', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-v1-migrations-'));
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await copyV1Migrations(dir);
    await migrateToLatest(db, dir);
    await sql`
      update ledger_identity
      set profile = 'live', initialized_at = now(), initialized_by = 'test', provision_digest = ${'a'.repeat(64)}
      where singleton
    `.execute(db);

    const cli = await runMigrateCli(target.url);
    assert.equal(cli.exitCode, 4);
    assert.equal((JSON.parse(cli.stderr) as { code: string }).code, 'CONFIG_DRIFT');
    await assert.rejects(() => migrateToLatest(db, path.resolve('db/migrations')), /V1_LEDGER/);
    await assert.rejects(
      () => getLedgerIdentity(db),
      (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
    );
    await assert.rejects(
      () => createInitialDatabaseProfileGuard().assertOperationalDatabase(db),
      (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
    );
    const applied = await sql<{ filename: string }>`select filename from schema_migrations order by filename`.execute(db);
    assert.deepEqual(applied.rows.map((row) => row.filename), [...V1_MIGRATIONS]);
    const table = await sql<{ present: boolean }>`select to_regclass('public.source_release') is not null as present`.execute(db);
    assert.equal(table.rows[0]?.present, false);
  } finally {
    await closeDb(db);
    await target.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unclassified database stopped at 0001-0003 upgrades to contract 2', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-v1-migrations-'));
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await copyV1Migrations(dir);
    await migrateToLatest(db, dir);
    const upgrade = await runMigrateCli(target.url);
    assert.equal(upgrade.exitCode, 0, upgrade.stderr);
    assert.deepEqual((JSON.parse(upgrade.stdout) as { migrationsApplied: string[] }).migrationsApplied, [
      '0004_source_release.sql',
    ]);
    const identity = await getLedgerIdentity(db);
    assert.equal(identity.schemaContract, LEDGER_SCHEMA_CONTRACT);
    const table = await sql<{ present: boolean }>`select to_regclass('public.source_release') is not null as present`.execute(db);
    assert.equal(table.rows[0]?.present, true);
  } finally {
    await closeDb(db);
    await target.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
