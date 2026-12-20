import { performance } from 'node:perf_hooks';
import type { Adapter } from './adapter.js';
import { createReviewedAdapter, type ReviewedConfig, type ReviewedSourceKey } from './reviewed-config.js';
import { abortableWait, type WriterSession } from './writer-session.js';

export interface DailyClock {
  wall(): Promise<Date>;
  monotonicMs(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

export interface DailyWaitNotice {
  durationMs: number;
  resumeAt: Date;
  reason: 'origin_pacing';
}

export interface DailyContext {
  profile: 'live' | 'simulation';
  clock: DailyClock;
  config: ReviewedConfig;
  evidenceDir?: string;
  /** Optional phase boundary notices; presentation belongs to the CLI. */
  onCollecting?: (sourceKey: string) => void;
  onWait?: (notice: DailyWaitNotice) => void;
  /** Test-only simulation adapters; never consulted for the live profile. */
  simulationAdapters?: Partial<Record<ReviewedSourceKey, Adapter>>;
  /** Test-only simulation adapter override used for reviewed replay exercises. */
  reviewAdapters?: Partial<Record<ReviewedSourceKey, Adapter>>;
}

export function resolveDailyAdapter(
  ctx: DailyContext,
  build: string,
  sourceKey: ReviewedSourceKey,
  options: { review?: boolean } = {},
): Adapter {
  if (ctx.profile === 'live') {
    if (ctx.simulationAdapters || ctx.reviewAdapters) {
      throw new Error('CONFIG_DRIFT: simulation adapter overrides are forbidden in live composition');
    }
    return createReviewedAdapter(build);
  }
  const override = options.review
    ? ctx.reviewAdapters?.[sourceKey] ?? ctx.simulationAdapters?.[sourceKey]
    : ctx.simulationAdapters?.[sourceKey];
  return override ?? createReviewedAdapter(build);
}

export function createSessionClock(session: WriterSession): DailyClock {
  return {
    wall: () => session.now(),
    monotonicMs: () => performance.now(),
    wait: (ms, signal) => abortableWait(ms, signal),
  };
}
