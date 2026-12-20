import { sql } from 'kysely';
import type { Executor } from './executor.js';

export interface GateRowInput {
  requestKey: string;
  boardSlug: string;
  configSlug: string;
  priceMinor: string;
  stock: string;
  currency: string;
}

export interface DailyComparison {
  boardSlug: string;
  configSlug: string;
  oldMinor: string | null;
  newMinor: string | null;
  oldPublicationId: string | null;
  oldInterpretationId: string | null;
  oldScheduledFor: string | null;
  thresholdPercent: 30;
  triggered: boolean;
  reason: 'NEW_COMPARABLE_BASELINE_REQUIRED' | 'PRICE_DRIFT_30' | null;
}

export interface BaselineProjection {
  primaryInterpretationId: string | null;
  primaryPublicationId: string | null;
  primaryScheduledFor: string | null;
  rows: Array<{
    boardSlug: string;
    publicationId: string;
    interpretationId: string;
    scheduledFor: string;
    priceMinor: string;
    currency: string;
  }>;
}

export interface DailyGateResult {
  kind: 'hold' | 'auto_accept';
  reasons: string[];
  baselineInterpretationId: string | null;
  baselineProjection: BaselineProjection;
  comparisons: DailyComparison[];
}

export function drift30(oldMinor: string, newMinor: string): boolean {
  const a = BigInt(oldMinor);
  const b = BigInt(newMinor);
  if (a <= 0n || b <= 0n) throw new Error('INVALID_PRICE');
  return (b >= a ? b - a : a - b) * 100n >= a * 30n;
}

export async function evaluateDailyGateTx(
  trx: Executor,
  input: {
    runId: string;
    scopeId: string;
    scheduledFor: Date;
    rows: GateRowInput[];
    priorInterpretationId?: string | null;
    currency?: string;
  },
): Promise<DailyGateResult> {
  const currency = input.currency ?? 'RUB';
  const runInfo = await sql<{
    origin: string;
    enrollment_id: string | null;
    comparison_digest: string | null;
  }>`
    select r.acquisition_origin as origin, r.enrollment_id::text as enrollment_id,
           e.boundary->>'comparisonDigest' as comparison_digest
    from run r
    left join daily_enrollment e on e.id = r.enrollment_id
    where r.id = ${input.runId}::bigint
  `.execute(trx);
  const run = runInfo.rows[0];
  if (!run) throw new Error('INTEGRITY_ERROR: daily gate run missing');
  if (run.enrollment_id === null || run.comparison_digest === null) {
    // Fixture/non-daily callers should never reach the daily gate; hold conservatively.
    return {
      kind: 'hold',
      reasons: ['BASELINE_REQUIRED'],
      baselineInterpretationId: null,
      baselineProjection: {
        primaryInterpretationId: null,
        primaryPublicationId: null,
        primaryScheduledFor: null,
        rows: [],
      },
      comparisons: [],
    };
  }

  const earlierRows = await sql<{
    board_slug: string;
    publication_id: string;
    interpretation_id: string;
    scheduled_for: Date;
    price_minor: string;
    currency: string;
  }>`
    select distinct on (b.slug)
      b.slug as board_slug,
      p.id::text as publication_id,
      i.id::text as interpretation_id,
      p.scheduled_for,
      o.price_minor::text as price_minor,
      o.currency
    from publication p
    join interpretation i on i.id = p.interpretation_id
    join run r on r.id = i.run_id
    join daily_enrollment e on e.id = r.enrollment_id
    join observation o on o.interpretation_id = i.id
    join board b on b.id = o.board_id
    where p.scope_id = ${input.scopeId}::bigint
      and p.scheduled_for < ${input.scheduledFor.toISOString()}::timestamptz
      and p.superseded_at is null
      and i.state = 'accepted'
      and r.acquisition_origin = ${run.origin}
      and e.boundary->>'comparisonDigest' = ${run.comparison_digest}
      and o.condition = 'new'
      and o.terms = 'regular'
      and o.currency = ${currency}
      and o.stock = 'in_stock'
      and o.price_minor is not null
    order by b.slug, p.scheduled_for desc, p.published_at desc, p.id desc, o.id desc
  `.execute(trx);

  const primaryRow = await sql<{
    publication_id: string;
    interpretation_id: string;
    scheduled_for: Date;
  }>`
    select p.id::text as publication_id, i.id::text as interpretation_id, p.scheduled_for
    from publication p
    join interpretation i on i.id = p.interpretation_id
    join run r on r.id = i.run_id
    join daily_enrollment e on e.id = r.enrollment_id
    where p.scope_id = ${input.scopeId}::bigint
      and p.scheduled_for < ${input.scheduledFor.toISOString()}::timestamptz
      and p.superseded_at is null
      and i.state = 'accepted'
      and r.acquisition_origin = ${run.origin}
      and e.boundary->>'comparisonDigest' = ${run.comparison_digest}
    order by p.scheduled_for desc, p.published_at desc, p.id desc
    limit 1
  `.execute(trx);
  let primary = primaryRow.rows[0];
  let earlierBaselineRows = earlierRows.rows;
  if (!primary && input.priorInterpretationId) {
    const sameSlotPub = await sql<{
      publication_id: string;
      interpretation_id: string;
      scheduled_for: Date;
    }>`
      select p.id::text as publication_id, i.id::text as interpretation_id, p.scheduled_for
      from publication p
      join interpretation i on i.id = p.interpretation_id
      where p.scope_id = ${input.scopeId}::bigint
        and p.scheduled_for = ${input.scheduledFor.toISOString()}::timestamptz
        and p.superseded_at is null
        and i.state = 'accepted'
        and i.id = ${input.priorInterpretationId}::bigint
      order by p.id desc
      limit 1
    `.execute(trx);
    const same = sameSlotPub.rows[0];
    if (same) {
      primary = same;
      earlierBaselineRows = (await sql<{
        board_slug: string;
        publication_id: string;
        interpretation_id: string;
        scheduled_for: Date;
        price_minor: string;
        currency: string;
      }>`
        select distinct on (b.slug)
          b.slug as board_slug, p.id::text as publication_id, i.id::text as interpretation_id,
          p.scheduled_for, o.price_minor::text as price_minor, o.currency
        from publication p
        join interpretation i on i.id = p.interpretation_id
        join observation o on o.interpretation_id = i.id
        join board b on b.id = o.board_id
        where p.id = ${same.publication_id}::bigint
          and o.condition = 'new' and o.terms = 'regular' and o.currency = ${currency}
          and o.stock = 'in_stock' and o.price_minor is not null
        order by b.slug, o.id desc
      `.execute(trx)).rows;
    }
  }
  const baselineRows = earlierBaselineRows.map((row) => ({
    boardSlug: row.board_slug,
    publicationId: row.publication_id,
    interpretationId: row.interpretation_id,
    scheduledFor: new Date(row.scheduled_for).toISOString(),
    priceMinor: String(row.price_minor),
    currency: row.currency,
  }));
  const baselineProjection: BaselineProjection = {
    primaryInterpretationId: primary ? primary.interpretation_id : null,
    primaryPublicationId: primary ? primary.publication_id : null,
    primaryScheduledFor: primary ? new Date(primary.scheduled_for).toISOString() : null,
    rows: baselineRows,
  };
  if (!primary) {
    return {
      kind: 'hold',
      reasons: ['BASELINE_REQUIRED'],
      baselineInterpretationId: null,
      baselineProjection,
      comparisons: [],
    };
  }

  const byBoard = new Map(baselineRows.map((row) => [row.boardSlug, row]));
  const reasons = new Set<string>();
  const comparisons: DailyComparison[] = [];
  for (const row of input.rows) {
    if (row.stock !== 'in_stock' || row.currency !== currency || row.priceMinor.length === 0) continue;
    const baseline = byBoard.get(row.boardSlug);
    if (!baseline) {
      reasons.add('NEW_COMPARABLE_BASELINE_REQUIRED');
      comparisons.push({
        boardSlug: row.boardSlug,
        configSlug: row.configSlug,
        oldMinor: null,
        newMinor: row.priceMinor,
        oldPublicationId: null,
        oldInterpretationId: null,
        oldScheduledFor: null,
        thresholdPercent: 30,
        triggered: true,
        reason: 'NEW_COMPARABLE_BASELINE_REQUIRED',
      });
      continue;
    }
    const triggered = drift30(baseline.priceMinor, row.priceMinor);
    if (triggered) reasons.add('PRICE_DRIFT_30');
    comparisons.push({
      boardSlug: row.boardSlug,
      configSlug: row.configSlug,
      oldMinor: baseline.priceMinor,
      newMinor: row.priceMinor,
      oldPublicationId: baseline.publicationId,
      oldInterpretationId: baseline.interpretationId,
      oldScheduledFor: baseline.scheduledFor,
      thresholdPercent: 30,
      triggered,
      reason: triggered ? 'PRICE_DRIFT_30' : null,
    });
  }
  return {
    kind: reasons.size > 0 ? 'hold' : 'auto_accept',
    reasons: [...reasons].sort(),
    baselineInterpretationId: primary.interpretation_id,
    baselineProjection,
    comparisons: comparisons.sort((a, b) => (a.boardSlug < b.boardSlug ? -1 : a.boardSlug > b.boardSlug ? 1 : 0)),
  };
}
