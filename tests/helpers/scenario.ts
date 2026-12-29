import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDb, createDb, type Db } from '../../src/db.ts';
import { migrateToLatest } from '../../src/db/migrate.ts';
import { createSessionClock, type DailyContext } from '../../src/domain/daily-clock.ts';
import {
  collectDailyCurrentDay,
  retryFailedDailyRun,
} from '../../src/domain/daily-collect.ts';
import {
  inspectInterpretation,
  reviewInterpretation,
} from '../../src/domain/daily-review.ts';
import {
  disableSourceStandalone,
  enrollSources,
  provisionReviewedLedger,
  type EnrollmentItemResult,
} from '../../src/domain/daily-ledger.ts';
import {
  getOperationCoverage,
  simulationReadProfile,
  type DateRange,
  type OperationReport,
} from '../../src/domain/operation-coverage.ts';
import { createReadContext } from '../../src/domain/read-context.ts';
import type { MarketConfig } from '../../src/domain/market-config.ts';
import { loadTestMarketConfig } from './market-config.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../../src/domain/daily-simulation.ts';
import type { WireResult } from '../../src/domain/daily-acquisition.ts';
import { runWithWriterSession, type WriterSession } from '../../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../../scripts/lib/embedded-db.ts';
import { RegardAdapter } from '../../src/sources/regard/adapter.ts';
import { CitilinkAdapter } from '../../src/sources/citilink/adapter.ts';

const pageCache = new Map<string, Uint8Array>();
const productSource: Record<string, string> = {
  '795365': 'regard',
  '493607': 'regard',
  '730436': 'regard',
  '745582': 'regard',
  '2192810': 'citilink',
  '2100619': 'citilink',
  '2083401': 'citilink',
  '2106127': 'citilink',
};
const fixtureDate: Record<string, string> = {
  '745582': '2026-12-29',
  '2106127': '2026-12-29',
};

export async function fixturePageBytes(productId: string): Promise<Uint8Array> {
  const cached = pageCache.get(productId);
  if (cached) return cached;
  const sourceKey = productSource[productId];
  if (!sourceKey) throw new Error(`unknown fixture product ${productId}`);
  const bytes = await readFile(
    path.resolve(
      `fixtures/sources/${sourceKey}/pages/${fixtureDate[productId] ?? '2026-12-19'}/product-${productId}.html`,
    ),
  );
  pageCache.set(productId, bytes);
  return bytes;
}

export type AcquisitionHandler = (
  input: Parameters<ScriptedAcquisition['dispatch']>[0],
  callIndex: number,
) => Promise<WireResult> | WireResult;

export function makeFixtureAcquisition(handler?: AcquisitionHandler): ScriptedAcquisition {
  let calls = 0;
  return new ScriptedAcquisition(async (input) => {
    calls += 1;
    if (handler) return handler(input, calls);
    return responseBytes(input, await fixturePageBytes(input.request.productId));
  });
}

export interface SimulationScenario {
  target: Awaited<ReturnType<typeof createFixtureDatabase>>;
  db: Db;
  evidenceDir: string;
  config: MarketConfig;
  clock: SimulationClock;
  ctx: DailyContext;
  runSim<T>(
    fn: (session: WriterSession) => Promise<T>,
    options?: { expectedProfile?: 'simulation' },
  ): Promise<T>;
  setClock(instant: string | Date): void;
  enroll(start: string, endBefore?: string): Promise<{ items: EnrollmentItemResult[] }>;
  collect(handler?: AcquisitionHandler): Promise<Awaited<ReturnType<typeof collectDailyCurrentDay>>>;
  retry(runId: string, handler?: AcquisitionHandler): Promise<Awaited<ReturnType<typeof retryFailedDailyRun>>>;
  inspect(interpretationId: string): Promise<Awaited<ReturnType<typeof inspectInterpretation>>>;
  approve(interpretationId: string, expectedPublicationId?: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  reject(interpretationId: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  replay(interpretationId: string, expectedPublicationId?: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  disable(sourceKey: string): Promise<void>;
  report(asOf: Date | string, requestedRange?: DateRange, marketKey?: string): Promise<OperationReport>;
  cleanup(): Promise<void>;
}

export async function createSimulationScenario(options: {
  start?: string;
  marketKey?: string;
} = {}): Promise<SimulationScenario> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-coverage-scenario-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadTestMarketConfig('ru-moscow', ['regard', 'citilink']);
    const clock = new SimulationClock(options.start ?? '2031-03-01T05:00:00.000Z');
    const ctx: DailyContext = {
      profile: 'simulation',
      clock,
      config,
      evidenceDir,
      simulationAdapters: { regard: new RegardAdapter(), citilink: new CitilinkAdapter() },
    };
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'simulation provision' }),
    );
    if (opened.busy) throw new Error('unexpected busy during provisioning');
    const runSim = async <T>(
      fn: (session: WriterSession) => Promise<T>,
      runOptions: { expectedProfile?: 'simulation' } = {},
    ): Promise<T> => {
      const result = await runWithWriterSession(
        target.url,
        {
          requireSchema: true,
          expectedProfile: runOptions.expectedProfile ?? 'simulation',
          verifyClock: false,
        },
        fn,
      );
      if (result.busy) throw new Error('unexpected busy writer session');
      return result.value;
    };
    const scenario: SimulationScenario = {
      target,
      db,
      evidenceDir,
      config,
      clock,
      ctx,
      runSim,
      setClock(instant) {
        clock.set(instant);
      },
      async enroll(start, endBefore) {
        return runSim((session) =>
          enrollSources(session, ctx, {
            start,
            endBefore: endBefore ?? null,
            opensLocal: '09:00',
            actor: 'test',
            reason: 'enroll reviewed scopes',
          }),
        );
      },
      async collect(handler) {
        return runSim((session) =>
          collectDailyCurrentDay(session, ctx, { acquisition: makeFixtureAcquisition(handler) }),
        );
      },
      async retry(runId, handler) {
        return runSim((session) =>
          retryFailedDailyRun(
            session,
            ctx,
            { acquisition: makeFixtureAcquisition(handler) },
            { runId },
          ),
        );
      },
      async inspect(interpretationId) {
        return runSim((session) => inspectInterpretation(session, ctx, { interpretationId }));
      },
      async approve(interpretationId, expectedPublicationId) {
        const digest = (await scenario.inspect(interpretationId)).reviewDigest;
        return runSim((session) =>
          reviewInterpretation(session, ctx, {
            action: 'approve',
            interpretationId,
            actor: 'owner',
            reason: 'manual evidence approval',
            reviewDigest: digest,
            ...(expectedPublicationId ? { expectedPublicationId } : {}),
          }),
        );
      },
      async reject(interpretationId) {
        const digest = (await scenario.inspect(interpretationId)).reviewDigest;
        return runSim((session) =>
          reviewInterpretation(session, ctx, {
            action: 'reject',
            interpretationId,
            actor: 'owner',
            reason: 'manual rejection',
            reviewDigest: digest,
          }),
        );
      },
      async replay(interpretationId, expectedPublicationId) {
        return runSim((session) =>
          reviewInterpretation(session, ctx, {
            action: 'replay',
            interpretationId,
            actor: 'owner',
            reason: 'offline replay',
            ...(expectedPublicationId ? { expectedPublicationId } : {}),
          }),
        );
      },
      async disable(sourceKey) {
        await disableSourceStandalone(target.url, {
          sourceKey,
          actor: 'operator',
          reason: 'coverage test disable',
          decidedAt: await clock.wall(),
        });
      },
      async report(asOf, requestedRange, marketKey) {
        const context = createReadContext(asOf, 'live');
        return getOperationCoverage(db, {
          marketKey: marketKey ?? 'ru-moscow',
          context,
          profile: simulationReadProfile(),
          ...(requestedRange ? { requestedRange } : {}),
        });
      },
      async cleanup() {
        await closeDb(db);
        await target.stop();
        await rm(evidenceDir, { recursive: true, force: true });
      },
    };
    return scenario;
  } catch (error) {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
    throw error;
  }
}

export { createSessionClock };
