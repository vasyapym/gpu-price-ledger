import type { Acquisition } from './daily-acquisition.js';
import { addDaysIso, localDateAt } from './daily-calendar.js';
import type { DailyContext } from './daily-clock.js';
import { collectDailyCurrentDay, type AttemptResult } from './daily-collect.js';
import { enrollSources, releaseEverEnrolled } from './daily-ledger.js';
import { DailyError } from './errors.js';
import type { MarketConfig } from './market-config.js';
import type { MarketKey } from '../markets.js';
import {
  ClockSkewError,
  SessionError,
  type WriterSession,
  type WriterSessionResult,
} from './writer-session.js';

export type SourceOutcome = 'published' | 'held' | 'gap' | 'stopped' | 'not_due' | 'done_today';

export interface SourceReport {
  key: string;
  outcome: SourceOutcome;
  detail?: string;
  runId?: string;
  interpretationId?: string;
}

export interface TickReport {
  market: MarketKey;
  admitted: string[];
  sources: SourceReport[];
}

export interface MarketLedger {
  config: MarketConfig;
  acquisition: Acquisition;
  open<T>(
    body: (session: WriterSession, ctx: DailyContext) => Promise<T>,
  ): Promise<WriterSessionResult<T>>;
}

export type MarketLedgers = readonly MarketLedger[];

/** Attempt status, or reason code for a skip. Any other skip is a stop. */
const OUTCOME: Readonly<Record<string, SourceOutcome>> = {
  published: 'published',
  already_published: 'done_today',
  review_required: 'held',
  quarantined: 'held',
  failed: 'gap',
  PRE_OPEN: 'not_due',
  WINDOW_CLOSED: 'not_due',
  NOT_ENROLLED: 'not_due',
  ALREADY_PUBLISHED: 'done_today',
  ALREADY_ATTEMPTED: 'done_today',
};

const SAFE_CODE = /^[A-Z0-9_]{3,64}$/;

function fromAttempt(key: string, r: AttemptResult | undefined): SourceReport {
  if (!r) return { key, outcome: 'not_due', detail: 'NOT_ENROLLED' };
  return {
    key,
    outcome: OUTCOME[r.status === 'skipped' ? r.reasonCode : r.status] ?? 'stopped',
    detail: SAFE_CODE.test(r.reasonCode) ? r.reasonCode : 'INTERNAL_ERROR',
    ...(r.runId ? { runId: r.runId } : {}),
    ...(r.interpretationId ? { interpretationId: r.interpretationId } : {}),
  };
}

/** Codes only: messages can carry URLs or paths. */
function failureCode(error: unknown): string {
  if (error instanceof SessionError) return error.kind === 'owner_lost' ? 'SESSION_LOST' : 'COMMIT_UNKNOWN';
  if (error instanceof ClockSkewError) return error.reasonCode;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && SAFE_CODE.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Ledger profile is')) return 'WRONG_PROFILE';
  if (/not initialized|Unsupported ledger schema/i.test(message)) return 'NOT_PROVISIONED';
  return /^([A-Z][A-Z0-9_]+):/.exec(message)?.[1] ?? 'INTERNAL_ERROR';
}

/** A new source starts today; the ledger makes a release switch start tomorrow. */
async function enrollRelease(
  session: WriterSession,
  ctx: DailyContext,
  key: string,
  id: string,
): Promise<void> {
  const today = await localDateAt(session.db, ctx.config.market.tz, await ctx.clock.wall());
  const input = { sourceKey: key, actor: 'daily-tick', reason: `scheduled enrollment of ${id}` };
  try {
    await enrollSources(session, ctx, { ...input, start: today });
  } catch (error) {
    if (!(error instanceof DailyError) || error.code !== 'RELEASE_SWITCH_NOT_PROSPECTIVE') throw error;
    await enrollSources(session, ctx, { ...input, start: addDaysIso(today, 1) });
  }
}

async function passSource(
  ledger: MarketLedger,
  key: string,
  admitted: string[],
): Promise<SourceReport> {
  const source = ledger.config.sources[key]!;
  if (source.status !== 'active') return { key, outcome: 'stopped', detail: 'SOURCE_NOT_ACTIVE' };
  try {
    const opened = await ledger.open(async (session, ctx) => {
      if (!(await releaseEverEnrolled(session.db, source))) {
        await enrollRelease(session, ctx, key, `${key}@${source.release}`);
        admitted.push(`${key}@${source.release}`);
      }
      return collectDailyCurrentDay(session, ctx, { acquisition: ledger.acquisition, sourceKey: key });
    });
    return opened.busy ? { key, outcome: 'gap', detail: 'WRITER_BUSY' } : fromAttempt(key, opened.value.results[0]);
  } catch (error) {
    const detail = failureCode(error);
    return { key, outcome: detail.startsWith('RELEASE_') ? 'stopped' : 'gap', detail };
  }
}

export async function tick(ledgers: MarketLedgers): Promise<TickReport[]> {
  const reports: TickReport[] = [];
  for (const { config, ...rest } of ledgers) {
    const report: TickReport = { market: config.marketKey, admitted: [], sources: [] };
    for (const key of Object.keys(config.sources)) {
      report.sources.push(await passSource({ config, ...rest }, key, report.admitted));
    }
    reports.push(report);
  }
  return reports;
}

export const needsAttention = (s: SourceReport): boolean =>
  s.outcome === 'held' ||
  s.outcome === 'gap' ||
  (s.outcome === 'stopped' && s.detail !== 'POLICY_DISABLED' && s.detail !== 'SOURCE_NOT_ACTIVE');
