import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import type { DailyContext } from '../src/domain/daily-clock.ts';
import {
  disableSourceStandalone,
  provisionReviewedLedger,
} from '../src/domain/daily-ledger.ts';
import { buildMarketConfig, type MarketConfig } from '../src/domain/market-config.ts';
import { SimulationClock } from '../src/domain/daily-simulation.ts';
import { admitSourceTx } from '../src/domain/source-release.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { releasesOf } from '../src/sources/contract.ts';
import { readCatalogs, readLock } from '../src/sources/lock.ts';
import { SOURCES } from '../src/sources/registry.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';

function bumpedConfig(
  marketKey: 'ru-moscow' | 'us-online',
  keys: readonly string[],
  key: string,
  release: number,
): MarketConfig {
  const catalogs = readCatalogs();
  const committed = readLock();
  const sources = SOURCES.map((source) => (source.key === key ? { ...source, release } : source));
  const selected = sources.filter(
    (source) => source.market === marketKey && keys.includes(source.key),
  );
  const lock: Record<string, string> = {};
  for (const item of releasesOf(selected, catalogs)) {
    const id = `${item.key}@${item.release}`;
    lock[id] = committed[id] ?? item.contractDigest;
  }
  return buildMarketConfig(marketKey, { sources: selected, catalogs, lock });
}

test('disabled source stays disabled through a new release', async () => {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-tick-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadTestMarketConfig('ru-moscow', ['regard']);
    const clock = new SimulationClock('2031-03-01T06:30:00.000Z');
    const ctx: DailyContext = { profile: 'simulation', clock, config, evidenceDir };
    const provisioned = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) => provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'tick kill-switch fixture' }),
    );
    assert.equal(provisioned.busy, false);
    await disableSourceStandalone(target.url, {
      sourceKey: 'regard',
      actor: 'operator',
      reason: 'kill-switch test',
    });
    const bumped = bumpedConfig('ru-moscow', ['regard'], 'regard', 2);
    const opened = await runWithWriterSession(
      target.url,
      {
        requireSchema: true,
        verifyClock: false,
        expectedProfile: 'simulation',
        expectedProvisionDigest: bumped.provisionDigest,
      },
      (session) =>
        session.transaction(async (trx) => {
          const admitted = await admitSourceTx(trx, bumped, 'regard', new Date('2031-03-01T06:30:00.000Z'));
          const source = await trx
            .selectFrom('source')
            .select('enabled')
            .where('key', '=', 'regard')
            .executeTakeFirstOrThrow();
          return { admitted, enabled: source.enabled };
        }),
    );
    assert.equal(opened.busy, false);
    if (!opened.busy) {
      assert.equal(opened.value.admitted.admitted, true);
      assert.equal(opened.value.enabled, false);
    }
    const row = await sql<{ enabled: boolean }>`select enabled from source where key = 'regard'`.execute(db);
    assert.equal(row.rows[0]?.enabled, false);
  } finally {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
