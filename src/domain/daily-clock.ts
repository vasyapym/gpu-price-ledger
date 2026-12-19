import { performance } from 'node:perf_hooks';
import type { Adapter } from './adapter.js';
import type { ReviewedConfig, ReviewedSourceKey } from './reviewed-config.js';
import { abortableWait, type WriterSession } from './writer-session.js';

export interface DailyClock {
  wall(): Promise<Date>;
  monotonicMs(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

export interface DailyContext {
  profile: 'live' | 'simulation';
  clock: DailyClock;
  config: ReviewedConfig;
  evidenceDir?: string;
  /** Test-only simulation adapter overrides used for reviewed replay exercises. */
  reviewAdapters?: Partial<Record<ReviewedSourceKey, Adapter>>;
}

export function createSessionClock(session: WriterSession): DailyClock {
  return {
    wall: () => session.now(),
    monotonicMs: () => performance.now(),
    wait: (ms, signal) => abortableWait(ms, signal),
  };
}
