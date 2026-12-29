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
import { inspectInterpretation, reviewInterpretation } from '../../src/domain/daily-review.ts';
import {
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
import type { SafetyPolicy } from '../../src/domain/boundary.ts';
import type { MarketConfig } from '../../src/domain/market-config.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../../src/domain/daily-simulation.ts';
import type { Adapter } from '../../src/domain/adapter.ts';
import type { WireResult } from '../../src/domain/daily-acquisition.ts';
import { runWithWriterSession, type WriterSession } from '../../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../../scripts/lib/embedded-db.ts';
import { loadTestMarketConfig } from './market-config.ts';
import {
  LEDGER_TEST_KEYS,
  loadUsFixture,
  usRoute,
  US_SOURCE_KEYS,
  type UsSourceKey,
} from './us-fixtures.ts';

const sourceByProductId: Record<string, UsSourceKey> = Object.fromEntries(
  US_SOURCE_KEYS.map((sourceKey) => [usRoute(sourceKey).productId, sourceKey]),
) as Record<string, UsSourceKey>;
const extraFixtureByProductId: Record<string, string> = {
  PNA10MW4U: 'pcnation-rtx5070-product.html',
  '197105870406': 'jarhearts-rtx5070-product.html',
};

export async function usFixtureBytes(productId: string): Promise<Uint8Array> {
  const extra = extraFixtureByProductId[productId];
  if (extra) return readFile(path.resolve('fixtures/sources/us/pages', extra));
  const sourceKey = sourceByProductId[productId];
  if (!sourceKey) throw new Error(`unknown US fixture product ${productId}`);
  return Buffer.from(await loadUsFixture(sourceKey), 'utf8');
}

export type UsAcquisitionHandler = (
  input: Parameters<ScriptedAcquisition['dispatch']>[0],
  callIndex: number,
) => Promise<WireResult> | WireResult;

export function makeUsFixtureAcquisition(handler?: UsAcquisitionHandler): ScriptedAcquisition {
  let calls = 0;
  return new ScriptedAcquisition(async (input) => {
    calls += 1;
    if (handler) return handler(input, calls);
    return responseBytes(input, await usFixtureBytes(input.request.productId));
  });
}

export interface UsSimulationScenario {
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
  collect(
    handler?: UsAcquisitionHandler,
    overrides?: { adapters?: Partial<Record<UsSourceKey, Adapter>> },
  ): Promise<Awaited<ReturnType<typeof collectDailyCurrentDay>>>;
  retry(
    runId: string,
    handler?: UsAcquisitionHandler,
  ): Promise<Awaited<ReturnType<typeof retryFailedDailyRun>>>;
  inspect(interpretationId: string): Promise<Awaited<ReturnType<typeof inspectInterpretation>>>;
  approve(interpretationId: string, expectedPublicationId?: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  reject(interpretationId: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  replay(
    interpretationId: string,
    expectedPublicationId?: string,
    options?: { reviewAdapters?: Partial<Record<UsSourceKey, Adapter>> },
  ): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  report(asOf: Date | string, requestedRange?: DateRange): Promise<OperationReport>;
  cleanup(): Promise<void>;
}

export async function createUsSimulationScenario(options: {
  start?: string;
  safetyPolicy?: SafetyPolicy;
  adapters?: Partial<Record<UsSourceKey, Adapter>>;
} = {}): Promise<UsSimulationScenario> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-us-scenario-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadTestMarketConfig(
      'us-online',
      LEDGER_TEST_KEYS,
      options.safetyPolicy ? { safetyPolicy: options.safetyPolicy } : {},
    );
    const clock = new SimulationClock(options.start ?? '2026-12-20T15:00:00.000Z');
    const ctx: DailyContext = {
      profile: 'simulation',
      clock,
      config,
      evidenceDir,
      ...(options.adapters ? { simulationAdapters: options.adapters } : {}),
    };
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) => provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'US simulation provision' }),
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
    const scenario: UsSimulationScenario = {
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
            reason: 'enroll reviewed US scopes',
          }),
        );
      },
      async collect(handler, overrides) {
        const collectCtx: DailyContext = overrides?.adapters
          ? { ...ctx, simulationAdapters: overrides.adapters }
          : ctx;
        return runSim((session) =>
          collectDailyCurrentDay(session, collectCtx, { acquisition: makeUsFixtureAcquisition(handler) }),
        );
      },
      async retry(runId, handler) {
        return runSim((session) =>
          retryFailedDailyRun(
            session,
            ctx,
            { acquisition: makeUsFixtureAcquisition(handler) },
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
            reason: 'manual US evidence approval',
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
            reason: 'manual US rejection',
            reviewDigest: digest,
          }),
        );
      },
      async replay(interpretationId, expectedPublicationId, replayOptions = {}) {
        const replayCtx: DailyContext = replayOptions.reviewAdapters
          ? { ...ctx, reviewAdapters: replayOptions.reviewAdapters }
          : ctx;
        return runSim((session) =>
          reviewInterpretation(session, replayCtx, {
            action: 'replay',
            interpretationId,
            actor: 'owner',
            reason: 'offline US replay',
            ...(expectedPublicationId ? { expectedPublicationId } : {}),
          }),
        );
      },
      async report(asOf, requestedRange) {
        const context = createReadContext(asOf, 'live');
        return getOperationCoverage(db, {
          marketKey: 'us-online',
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
