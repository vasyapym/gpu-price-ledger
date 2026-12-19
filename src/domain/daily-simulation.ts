import type { DailyClock } from './daily-clock.js';
import type { Acquisition, DispatchInput, WireResult } from './daily-acquisition.js';
import { SessionError } from './writer-session.js';

/** Deterministic advancing clock used only by the simulation profile and tests. */
export class SimulationClock implements DailyClock {
  private currentMs: number;
  readonly waits: number[] = [];

  constructor(start: Date | string) {
    const date = start instanceof Date ? start : new Date(start);
    if (Number.isNaN(date.getTime())) throw new Error('invalid simulation clock start');
    this.currentMs = date.getTime();
  }

  async wall(): Promise<Date> {
    return new Date(this.currentMs);
  }

  monotonicMs(): number {
    return this.currentMs;
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new Error('simulation clock cannot move backwards');
    this.currentMs += Math.trunc(ms);
  }

  set(instant: Date | string): void {
    const date = instant instanceof Date ? instant : new Date(instant);
    if (Number.isNaN(date.getTime())) throw new Error('invalid simulation clock instant');
    this.currentMs = date.getTime();
  }

  async wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new SessionError('owner_lost', 'session aborted during simulation wait');
    if (ms > 0) {
      this.waits.push(Math.trunc(ms));
      this.advance(ms);
    }
  }
}

export class ScriptedAcquisition implements Acquisition {
  readonly calls: DispatchInput[] = [];
  private readonly handler: (input: DispatchInput) => Promise<WireResult> | WireResult;

  constructor(handler: (input: DispatchInput) => Promise<WireResult> | WireResult) {
    this.handler = handler;
  }

  async dispatch(input: DispatchInput): Promise<WireResult> {
    this.calls.push(input);
    return this.handler(input);
  }
}

export function responseBytes(
  input: DispatchInput,
  bytes: Uint8Array,
  status = 200,
  retryAfter: string | null = null,
): WireResult {
  return {
    kind: 'response',
    status,
    finalUrl: input.request.url,
    bytes,
    retryAfter,
    mediaType: 'text/html',
  };
}
