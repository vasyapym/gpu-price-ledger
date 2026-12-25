import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import type { DailyContext } from '../src/domain/daily-clock.ts';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import {
  EVIDENCE_MANIFEST_NAME,
  assertDedicatedLiveEvidenceRoot,
  initializeLiveEvidenceRoot,
  verifyLiveEvidenceRoot,
} from '../src/domain/live-evidence.ts';
import { storageReport } from '../src/domain/live-operations.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { SimulationClock } from '../src/domain/daily-simulation.ts';
import { runWithWriterSession, type WriterSession } from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

interface LiveSetup {
  target: Awaited<ReturnType<typeof createFixtureDatabase>>;
  db: ReturnType<typeof createDb>;
  config: Awaited<ReturnType<typeof loadMarketConfig>>;
  clock: SimulationClock;
  parentDir: string;
  cleanup: () => Promise<void>;
  run: <T>(rootDir: string | undefined, fn: (session: WriterSession, ctx: DailyContext) => Promise<T>) => Promise<T>;
}

async function setupLive(): Promise<LiveSetup> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const parentDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-live-evidence-test-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadMarketConfig('ru-moscow');
    const clock = new SimulationClock('2026-12-19T06:30:00.000Z');
    const baseCtx: DailyContext = { profile: 'live', clock, config };
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) => provisionReviewedLedger(session, baseCtx, { actor: 'operator', reason: 'live provision' }),
    );
    if (opened.busy) throw new Error('unexpected busy during provisioning');
    return {
      target,
      db,
      config,
      clock,
      parentDir,
      cleanup: async () => {
        await closeDb(db);
        await target.stop();
        await rm(parentDir, { recursive: true, force: true });
      },
      run: async (rootDir, fn) => {
        const opened = await runWithWriterSession(
          target.url,
          { requireSchema: true, expectedProfile: 'live', verifyClock: false },
          (session) => {
            const ctx: DailyContext = {
              profile: 'live',
              clock,
              config,
              ...(rootDir ? { evidenceDir: rootDir } : {}),
            };
            return fn(session, ctx);
          },
        );
        if (opened.busy) throw new Error('unexpected busy writer session');
        return opened.value;
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop();
    await rm(parentDir, { recursive: true, force: true });
    throw error;
  }
}

test('evidence-init binds a new private root by random storeId and refuses rebinding/tampering', async () => {
  const setup = await setupLive();
  try {
    const root = path.join(setup.parentDir, 'live-root');
    const first = await setup.run(root, (session, ctx) =>
      initializeLiveEvidenceRoot(session, ctx, { actor: 'operator', reason: 'bind live evidence store' }),
    );
    assert.equal(first.status, 'initialized');
    assert.equal(first.format, 1);
    assert.equal(first.ledgerId, (await setup.run(undefined, async (session) => session.ledgerId)));
    assert.match(first.storeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const manifestRaw = JSON.parse(
      await readFile(path.join(root, EVIDENCE_MANIFEST_NAME), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(manifestRaw.format, 1);
    assert.equal(manifestRaw.ledgerId, first.ledgerId);
    assert.equal(manifestRaw.storeId, first.storeId);
    assert.equal(manifestRaw.hash, 'sha256');
    assert.equal(manifestRaw.layout, 'flat-v1');
    assert.equal(Object.hasOwn(manifestRaw, 'path'), false);

    const repeat = await setup.run(root, (session, ctx) =>
      initializeLiveEvidenceRoot(session, ctx, { actor: 'operator', reason: 'repeat evidence-init' }),
    );
    assert.equal(repeat.status, 'already_initialized');
    assert.equal(repeat.storeId, first.storeId);
    assert.equal(repeat.decisionId, first.decisionId);

    const verified = await setup.run(root, (session, ctx) =>
      verifyLiveEvidenceRoot(session, ctx, { probe: false, requireReferencedBody: false }),
    );
    assert.equal(verified.manifest.storeId, first.storeId);

    const storage = await setup.run(root, (session, ctx) => storageReport(session, ctx));
    assert.equal(storage.verification, 'metadata_only');
    assert.equal(storage.ledgerIdMatched, true);
    assert.equal(storage.storeId, first.storeId);
    assert.equal(storage.captures.referencedCount, 0);

    // A different empty directory cannot replace the bound store after initialization.
    const otherRoot = path.join(setup.parentDir, 'other-empty');
    await mkdir(otherRoot, { mode: 0o700 });
    await assert.rejects(
      () =>
        setup.run(otherRoot, (session, ctx) =>
          initializeLiveEvidenceRoot(session, ctx, { actor: 'operator', reason: 'rebind attempt' }),
        ),
      /EVIDENCE_ROOT_MISMATCH|does not match existing evidence binding/,
    );

    // Missing or tampered manifest is refused, never silently recreated.
    await rm(path.join(root, EVIDENCE_MANIFEST_NAME));
    await assert.rejects(
      () =>
        setup.run(root, (session, ctx) =>
          initializeLiveEvidenceRoot(session, ctx, { actor: 'operator', reason: 'reinit attempt' }),
        ),
      /EVIDENCE_ROOT_MISMATCH|does not match existing evidence binding/,
    );
    await writeFile(
      path.join(root, EVIDENCE_MANIFEST_NAME),
      JSON.stringify({ format: 1, ledgerId: first.ledgerId, storeId: '00000000-0000-4000-8000-000000000000', hash: 'sha256', layout: 'flat-v1' }),
    );
    await assert.rejects(
      () =>
        setup.run(root, (session, ctx) =>
          verifyLiveEvidenceRoot(session, ctx, { probe: false, requireReferencedBody: false }),
        ),
      /EVIDENCE_ROOT_MISMATCH|does not match ledger binding/,
    );
    await chmod(root, 0o755);
    await assert.rejects(
      () =>
        setup.run(root, (session, ctx) =>
          verifyLiveEvidenceRoot(session, ctx, { probe: false, requireReferencedBody: false }),
        ),
      /EVIDENCE_ROOT_MISMATCH|live evidence root/,
    );
    assert.throws(
      () => assertDedicatedLiveEvidenceRoot(path.resolve('.')),
      /EVIDENCE_ROOT_MISMATCH|outside repository/,
    );
  } finally {
    await setup.cleanup();
  }
});
