import type { Tx } from './executor.js';
import { DailyError } from './errors.js';
import { assertPublishableReleaseTx } from './source-release.js';
import type { ReviewedBoundary } from './reviewed-config.js';

export type PublicationMode =
  | { kind: 'initial' }
  | {
      kind: 'approval';
      priorInterpretationId: string;
      actor: string;
      reason: string;
      expectedPublicationId: null;
    }
  | {
      kind: 'correction';
      priorInterpretationId: string;
      expectedPublicationId: string;
      actor: string;
      reason: string;
    }
  | {
      kind: 'replay_initial';
      priorInterpretationId: string;
      actor: string;
      reason: string;
      expectedPublicationId: null;
    };

export interface PublishInput {
  interpretationId: string;
  scopeId: string;
  scheduledFor: Date;
  mode: PublicationMode;
}

export interface PublishResult {
  publicationId: string;
  supersededPublicationId: string | null;
  alreadyPublished: boolean;
}

function sameInstant(left: Date, right: Date): boolean {
  return left.getTime() === right.getTime();
}

/**
 * One publication pointer service used by daily collection/review, fixture ingest/replay and
 * synthetic ingestion. The transaction executor is owned by the caller.
 */
export async function publishTx(
  trx: Tx,
  input: PublishInput,
  at: Date,
): Promise<PublishResult> {
  const scope = await trx
    .selectFrom('scope')
    .select(['id', 'source_id'])
    .where('id', '=', input.scopeId)
    .forUpdate()
    .executeTakeFirst();
  if (!scope) throw new DailyError('INTEGRITY_ERROR', `scope not found: ${input.scopeId}`);

  const source = await trx
    .selectFrom('source')
    .select(['id', 'key', 'enabled'])
    .where('id', '=', scope.source_id)
    .forUpdate()
    .executeTakeFirstOrThrow();

  const loaded = await trx
    .selectFrom('interpretation as i')
    .innerJoin('run as r', 'r.id', 'i.run_id')
    .select([
      'i.id',
      'i.state',
      'i.scope_id',
      'i.scheduled_for',
      'i.policy_id',
      'i.supersedes_id',
      'i.run_id',
      'r.acquisition_origin',
      'r.status as runStatus',
      'r.enrollment_id',
      'r.local_date',
      'r.scope_id as runScopeId',
      'r.scheduled_for as runScheduledFor',
      'r.policy_id as runPolicyId',
    ])
    .where('i.id', '=', input.interpretationId)
    .executeTakeFirst();
  if (!loaded) throw new DailyError('INTEGRITY_ERROR', `interpretation not found: ${input.interpretationId}`);
  if (loaded.enrollment_id !== null) {
    const enrollment = await trx
      .selectFrom('daily_enrollment')
      .select(['boundary'])
      .where('id', '=', loaded.enrollment_id)
      .executeTakeFirst();
    await assertPublishableReleaseTx(trx, source.key, enrollment?.boundary as ReviewedBoundary | null | undefined);
  }
  if (loaded.state !== 'accepted') {
    throw new DailyError('NOT_PUBLISHABLE', `interpretation ${loaded.id} is ${loaded.state}; not publishable`);
  }
  if (
    loaded.scope_id !== input.scopeId ||
    loaded.runScopeId !== loaded.scope_id ||
    !sameInstant(new Date(loaded.scheduled_for), input.scheduledFor) ||
    !sameInstant(new Date(loaded.runScheduledFor), input.scheduledFor)
  ) {
    throw new DailyError('INTEGRITY_ERROR', 'interpretation scope/slot does not match publish input');
  }
  if (loaded.runPolicyId !== loaded.policy_id) {
    throw new DailyError('INTEGRITY_ERROR', 'interpretation policy lineage mismatch');
  }
  const daily = loaded.acquisition_origin === 'live_http' || loaded.acquisition_origin === 'simulation';

  const observationRow = await trx
    .selectFrom('observation')
    .select([trx.fn.countAll<string>().as('count')])
    .where('interpretation_id', '=', loaded.id)
    .executeTakeFirst();
  if (Number(observationRow?.count ?? 0) === 0) {
    throw new DailyError('NOT_PUBLISHABLE', 'interpretation has no sealed observations');
  }

  const active = await trx
    .selectFrom('publication')
    .select(['id', 'interpretation_id', 'published_at'])
    .where('scope_id', '=', input.scopeId)
    .where('scheduled_for', '=', input.scheduledFor)
    .where('superseded_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();

  // Idempotent same-interpretation publication is checked before terminal eligibility so a
  // repeated acknowledged operation still returns its existing identity.
  if (active && active.interpretation_id === loaded.id) {
    return { publicationId: active.id, supersededPublicationId: null, alreadyPublished: true };
  }

  if (daily && !source.enabled) {
    throw new DailyError('POLICY_DISABLED', `source ${source.key} is disabled; publication refused`);
  }

  let supersededPublicationId: string | null = null;
  if (input.mode.kind === 'correction') {
    if (!active) throw new DailyError('NO_ACTIVE_PUBLICATION', 'correction requires an active publication');
    if (active.id !== input.mode.expectedPublicationId) {
      throw new DailyError('STALE_PREDECESSOR', 'expected publication is not the active pointer');
    }
    const prior = await trx
      .selectFrom('interpretation')
      .select(['id', 'state', 'run_id', 'scope_id', 'scheduled_for'])
      .where('id', '=', input.mode.priorInterpretationId)
      .executeTakeFirst();
    if (
      !prior ||
      prior.scope_id !== loaded.scope_id ||
      !sameInstant(new Date(prior.scheduled_for), input.scheduledFor)
    ) {
      throw new DailyError('STALE_PREDECESSOR', 'prior interpretation does not belong to this slot');
    }
    let lineageOk = active.interpretation_id === prior.id;
    if (!lineageOk && daily) {
      const proposal = await trx
        .selectFrom('ledger_decision')
        .select(['id', 'expected_publication_id'])
        .where('prior_interpretation_id', '=', prior.id)
        .where('action', 'in', ['replay', 'correct'])
        .orderBy('id', 'desc')
        .executeTakeFirst();
      lineageOk = proposal?.expected_publication_id === active.id;
    }
    if (!lineageOk) {
      throw new DailyError('STALE_PREDECESSOR', 'prior interpretation does not lead to the active publication');
    }
    if (loaded.supersedes_id !== prior.id) {
      throw new DailyError('STALE_PREDECESSOR', 'new interpretation does not supersede the reviewed candidate');
    }
    supersededPublicationId = active.id;
    const updated = await trx
      .updateTable('publication')
      .set({ superseded_at: at })
      .where('id', '=', active.id)
      .where('superseded_at', 'is', null)
      .executeTakeFirst();
    if (Number(updated?.numUpdatedRows ?? 0) !== 1) {
      throw new DailyError('STALE_PREDECESSOR', 'active publication changed during correction');
    }
  } else if (active) {
    throw new DailyError('ACTIVE_PUBLICATION_EXISTS', 'another active publication exists for this slot');
  }

  if (input.mode.kind === 'initial') {
    if (loaded.supersedes_id !== null) {
      throw new DailyError('STALE_PREDECESSOR', 'initial publication requires a root interpretation');
    }
    if (daily) {
      const priorCount = await trx
        .selectFrom('publication')
        .select([trx.fn.countAll<string>().as('count')])
        .where('scope_id', '=', input.scopeId)
        .where('scheduled_for', '=', input.scheduledFor)
        .executeTakeFirst();
      if (Number(priorCount?.count ?? 0) > 0) {
        throw new DailyError('CORRECTION_REQUIRED', 'slot already has publication history');
      }
    }
  } else if (input.mode.kind === 'approval' || input.mode.kind === 'replay_initial') {
    const prior = await trx
      .selectFrom('interpretation')
      .select(['id', 'state', 'run_id', 'scope_id', 'scheduled_for'])
      .where('id', '=', input.mode.priorInterpretationId)
      .executeTakeFirst();
    if (
      !prior ||
      prior.scope_id !== loaded.scope_id ||
      !sameInstant(new Date(prior.scheduled_for), input.scheduledFor)
    ) {
      throw new DailyError('STALE_PREDECESSOR', 'prior interpretation does not belong to this slot');
    }
    if (loaded.supersedes_id !== prior.id) {
      throw new DailyError('STALE_PREDECESSOR', 'new interpretation does not supersede the prior candidate');
    }
    if (input.mode.kind === 'approval' && prior.state !== 'review_required') {
      throw new DailyError('STALE_PREDECESSOR', 'approval requires an unresolved review_required candidate');
    }
    if (input.mode.kind === 'replay_initial' && prior.state === 'accepted') {
      throw new DailyError('STALE_PREDECESSOR', 'accepted prior requires explicit correction publication');
    }
  }

  const reason =
    input.mode.kind === 'initial'
      ? null
      : input.mode.reason;
  const inserted = await trx
    .insertInto('publication')
    .values({
      scope_id: input.scopeId,
      scheduled_for: input.scheduledFor,
      interpretation_id: loaded.id,
      published_at: at,
      superseded_at: null,
      reason,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return {
    publicationId: inserted.id,
    supersededPublicationId,
    alreadyPublished: false,
  };
}
