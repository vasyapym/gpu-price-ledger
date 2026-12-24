import { sql } from 'kysely';
import type { DailyContext } from './daily-clock.js';
import { addDaysIso, localDateAt, parseIsoDateStrict } from './daily-calendar.js';
import { DailyError } from './errors.js';
import type { Tx } from './executor.js';
import { LEDGER_SCHEMA_CONTRACT, getLedgerIdentity, type LedgerProfile } from './profile-guard.js';
import { originFor } from '../sources/registry.js';
import { ALL_REVIEWED_SOURCE_KEYS, type ReviewedBoundary, type ReviewedConfig, type ReviewedSourceKey } from './reviewed-config.js';
import { ensureMarket, ensurePolicy, ensureScope, ensureSource } from './registry.js';
import { seedCatalogTx } from './catalog.js';
import { withStandaloneTransaction, type WriterSession } from './writer-session.js';

export function requireNonBlank(value: string | undefined, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DailyError('INVALID_USAGE', `${field} must be non-empty`);
  }
  return value.trim();
}

export function requireBigintId(value: string | undefined, field: string): string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) {
    throw new DailyError('INVALID_USAGE', `${field} must be a canonical positive decimal bigint ID`);
  }
  return value;
}

export async function dbNow(trx: Tx): Promise<Date> {
  const result = await sql<{ t: Date }>`select date_trunc('milliseconds', clock_timestamp()) as t`.execute(trx);
  const t = result.rows[0]?.t;
  if (!(t instanceof Date)) throw new DailyError('INTERNAL_ERROR', 'could not sample DB clock');
  return t;
}

async function assertContextProfile(trx: Tx, ctx: DailyContext): Promise<void> {
  const identity = await getLedgerIdentity(trx);
  if (identity.profile !== ctx.profile) {
    throw new DailyError('WRONG_PROFILE', `ledger profile is '${identity.profile}', expected '${ctx.profile}'`);
  }
}

async function verifyProvisionedState(
  trx: Tx,
  config: ReviewedConfig,
): Promise<{ sourceIds: Record<ReviewedSourceKey, string>; scopeIds: Record<ReviewedSourceKey, string> }> {
  const sourceKeys = Object.keys(config.sources).sort();
  const sources = await trx
    .selectFrom('source')
    .select(['id', 'key', 'store_name', 'homepage', 'enabled'])
    .orderBy('key')
    .execute();
  if (sources.map((row) => row.key).join(',') !== sourceKeys.join(',')) {
    throw new DailyError('CONFIG_DRIFT', 'provisioned source set differs from reviewed config');
  }
  const market = await trx
    .selectFrom('market')
    .select(['id', 'key', 'country', 'region', 'display_name', 'tz'])
    .where('key', '=', config.market.key)
    .executeTakeFirst();
  if (
    !market ||
    market.country !== config.market.country ||
    market.region !== config.market.region ||
    market.display_name !== config.market.displayName ||
    market.tz !== config.market.tz
  ) {
    throw new DailyError('CONFIG_DRIFT', 'provisioned market differs from reviewed config');
  }

  const sourceIds = {} as Record<ReviewedSourceKey, string>;
  const scopeIds = {} as Record<ReviewedSourceKey, string>;
  for (const key of Object.keys(config.sources) as ReviewedSourceKey[]) {
    const expected = config.sources[key]!;
    const source = sources.find((row) => row.key === key);
    if (!source || source.store_name !== expected.storeName || source.homepage !== expected.homepage) {
      throw new DailyError('CONFIG_DRIFT', `provisioned source metadata differs for ${key}`);
    }
    sourceIds[key] = source.id;
    const policy = await trx
      .selectFrom('source_policy')
      .select(['id', 'rights', 'trust_class'])
      .where('source_id', '=', source.id)
      .where('version', '=', expected.policyVersion)
      .executeTakeFirst();
    if (!policy || policy.rights !== expected.rights || policy.trust_class !== expected.trustClass) {
      throw new DailyError('CONFIG_DRIFT', `provisioned policy differs for ${key}`);
    }
    const scope = await trx
      .selectFrom('scope')
      .select(['id', 'locale', 'channel', 'assortment', 'boundary_version'])
      .where('source_id', '=', source.id)
      .where('market_id', '=', market.id)
      .where('locale', '=', expected.locale)
      .where('channel', '=', expected.channel)
      .where('assortment', '=', expected.assortment)
      .where('boundary_version', '=', expected.boundaryVersion)
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (!scope) throw new DailyError('CONFIG_DRIFT', `provisioned scope missing for ${key}`);
    scopeIds[key] = scope.id;
  }

  for (const family of config.catalogProjection.families) {
    const row = await trx.selectFrom('gpu_family').select(['vendor', 'model']).where('slug', '=', family.slug).executeTakeFirst();
    if (!row || row.vendor !== family.vendor || row.model !== family.model) {
      throw new DailyError('CONFIG_DRIFT', `provisioned catalog family differs for ${family.slug}`);
    }
  }
  for (const board of config.catalogProjection.boards) {
    const row = await trx
      .selectFrom('board')
      .innerJoin('gpu_config', 'gpu_config.id', 'board.config_id')
      .select(['board.brand', 'board.variant', 'board.revision', 'gpu_config.slug as configSlug'])
      .where('board.slug', '=', board.slug)
      .executeTakeFirst();
    if (
      !row ||
      row.brand !== board.brand ||
      row.variant !== board.variant ||
      row.revision !== board.revision ||
      row.configSlug !== board.configSlug
    ) {
      throw new DailyError('CONFIG_DRIFT', `provisioned catalog board differs for ${board.slug}`);
    }
    for (const identifier of board.identifiers) {
      const found = await trx
        .selectFrom('identifier')
        .innerJoin('board', 'board.id', 'identifier.board_id')
        .select('identifier.id')
        .where('identifier.kind', '=', identifier.kind)
        .where('identifier.namespace', '=', identifier.namespace)
        .where('identifier.value', '=', identifier.value)
        .where('board.slug', '=', board.slug)
        .executeTakeFirst();
      if (!found) throw new DailyError('CONFIG_DRIFT', `provisioned identifier missing for ${board.slug}`);
    }
  }
  return { sourceIds, scopeIds };
}

export interface ProvisionResult {
  status: 'provisioned' | 'already_provisioned';
  profile: 'live' | 'simulation';
  ledgerId: string;
  decisionId: string | null;
  sourceIds: Record<ReviewedSourceKey, string>;
  scopeIds: Record<ReviewedSourceKey, string>;
  enabled: Record<ReviewedSourceKey, boolean>;
  disabledSources: string[];
}

export async function provisionReviewedLedger(
  session: WriterSession,
  ctx: DailyContext,
  input: { actor: string; reason: string },
): Promise<ProvisionResult> {
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  const targetProfile: LedgerProfile = ctx.profile;
  const config = ctx.config;
  const now = await ctx.clock.wall();

  return session.transaction(async (trx) => {
    const locked = await trx
      .selectFrom('ledger_identity')
      .select(['ledger_id', 'profile', 'provision_digest'])
      .where('singleton', '=', true)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (locked.profile === targetProfile) {
      if (locked.provision_digest !== config.provisionDigest) {
        throw new DailyError('CONFIG_DRIFT', 'provisioned ledger digest differs from reviewed config');
      }
      const state = await verifyProvisionedState(trx, config);
      const sources = await trx
        .selectFrom('source')
        .select(['key', 'enabled'])
        .orderBy('key')
        .execute();
      const enabled = {} as Record<ReviewedSourceKey, boolean>;
      for (const key of Object.keys(config.sources) as ReviewedSourceKey[]) {
        enabled[key] = sources.find((row) => row.key === key)?.enabled === true;
      }
      const disabledSources = Object.keys(config.sources).filter((key) => !enabled[key as ReviewedSourceKey]);
      return {
        status: 'already_provisioned',
        profile: targetProfile,
        ledgerId: locked.ledger_id,
        decisionId: null,
        sourceIds: state.sourceIds,
        scopeIds: state.scopeIds,
        enabled,
        disabledSources,
      };
    }
    if (locked.profile !== 'unclassified') {
      throw new DailyError('WRONG_PROFILE', `ledger is already classified as '${locked.profile}'`);
    }
    if (locked.provision_digest !== null) {
      throw new DailyError('CONFIG_DRIFT', 'unclassified ledger unexpectedly has a provision digest');
    }

    const classified = await sql<{ ledger_id: string }>`
      update ledger_identity
      set profile = ${targetProfile}, initialized_at = date_trunc('milliseconds', clock_timestamp()),
          initialized_by = ${actor}, provision_digest = ${config.provisionDigest}
      where singleton and profile = 'unclassified'
      returning ledger_id::text
    `.execute(trx);
    const ledgerId = classified.rows[0]?.ledger_id;
    if (!ledgerId) throw new DailyError('INTERNAL_ERROR', 'ledger classification did not return identity');

    await seedCatalogTx(trx, config.catalog);
    const marketId = await ensureMarket(trx, config.market);
    const sourceIds = {} as Record<ReviewedSourceKey, string>;
    const scopeIds = {} as Record<ReviewedSourceKey, string>;
    const enabled = {} as Record<ReviewedSourceKey, boolean>;
    for (const key of Object.keys(config.sources) as ReviewedSourceKey[]) {
      const sourceConfig = config.sources[key]!;
      const sourceId = await ensureSource(trx, {
        key: sourceConfig.sourceKey,
        storeName: sourceConfig.storeName,
        homepage: sourceConfig.homepage,
        enabled: sourceConfig.enabled,
      });
      sourceIds[key] = sourceId;
      enabled[key] = sourceConfig.enabled;
      await ensurePolicy(trx, sourceId, {
        version: sourceConfig.policyVersion,
        rights: sourceConfig.rights,
        trustClass: sourceConfig.trustClass,
        reviewedAt: now,
      });
      const scopeId = await ensureScope(trx, sourceId, marketId, {
        locale: sourceConfig.locale,
        channel: sourceConfig.channel,
        assortment: sourceConfig.assortment,
        boundaryVersion: sourceConfig.boundaryVersion,
        activeFrom: now,
        activeUntil: null,
      });
      scopeIds[key] = scopeId;
    }

    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'provision',
        actor,
        reason,
        decided_at: now,
        source_id: null,
        enrollment_id: null,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: {
          profile: targetProfile,
          marketKey: config.market.key,
          sourceKeys: Object.keys(config.sources),
          provisionDigest: config.provisionDigest,
          semanticConfigDigest: config.semanticConfigDigest,
          boundaries: Object.fromEntries(
            (Object.keys(config.sources) as ReviewedSourceKey[]).map((key) => [
              key,
              { boundaryDigest: config.boundary(key).boundaryDigest, comparisonDigest: config.boundary(key).boundary.comparisonDigest, contextDigest: config.boundary(key).boundary.contextDigest },
            ]),
          ),
        },
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const state = await verifyProvisionedState(trx, config);
    return {
      status: 'provisioned' as const,
      profile: targetProfile,
      ledgerId,
      decisionId: decision.id,
      sourceIds: state.sourceIds,
      scopeIds: state.scopeIds,
      enabled,
      disabledSources: Object.keys(config.sources).filter((key) => !enabled[key as ReviewedSourceKey]),
    };
  });
}

export interface EnrollmentItemResult {
  sourceKey: ReviewedSourceKey;
  status: 'enrolled' | 'already_enrolled';
  enrollmentId: string;
  scopeId: string;
  policyId: string;
  boundaryDigest: string;
  startsOn: string;
  endsBefore: string | null;
  decisionId: string | null;
}

export async function enrollSources(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    start: string;
    endBefore?: string | null;
    sourceKey?: string | null;
    opensLocal?: string | null;
    actor: string;
    reason: string;
  },
): Promise<{ status: 'enrolled' | 'already_enrolled'; ledgerId: string; items: EnrollmentItemResult[] }> {
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  const start = parseIsoDateStrict(input.start, '--start');
  const endBefore = input.endBefore ? parseIsoDateStrict(input.endBefore, '--end-before') : null;
  if (endBefore !== null && endBefore <= start) {
    throw new DailyError('INVALID_USAGE', '--end-before must be strictly later than --start');
  }
  const rawOpensLocal = input.opensLocal === undefined || input.opensLocal === null ? '09:00' : input.opensLocal.trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rawOpensLocal)) {
    throw new DailyError('INVALID_USAGE', '--opens-at must be HH:MM in 00:00-23:59');
  }
  const opensLocal = `${rawOpensLocal}:00`;
  const keys: ReviewedSourceKey[] = input.sourceKey
    ? [input.sourceKey as ReviewedSourceKey]
    : (Object.keys(ctx.config.sources) as ReviewedSourceKey[]);
  for (const key of keys) {
    if (!ctx.config.sources[key]) throw new DailyError('INVALID_USAGE', `unknown source key: ${key}`);
  }
  const now = await ctx.clock.wall();
  const ledgerId = session.ledgerId;

  return session.transaction(async (trx) => {
    await assertContextProfile(trx, ctx);
    const market = await trx
      .selectFrom('market')
      .select('id')
      .where('key', '=', ctx.config.market.key)
      .executeTakeFirst();
    if (!market) throw new DailyError('CONFIG_DRIFT', 'reviewed market is not provisioned');
    const items: EnrollmentItemResult[] = [];

    for (const key of keys) {
      const sourceConfig = ctx.config.sources[key]!;
      const source = await trx
        .selectFrom('source')
        .select('id')
        .where('key', '=', sourceConfig.sourceKey)
        .executeTakeFirst();
      if (!source) throw new DailyError('CONFIG_DRIFT', `source ${key} is not provisioned`);
      const scope = await trx
        .selectFrom('scope')
        .select(['id', 'source_id', 'locale', 'channel', 'assortment', 'boundary_version'])
        .where('source_id', '=', source.id)
        .where('market_id', '=', market.id)
        .where('locale', '=', sourceConfig.locale)
        .where('channel', '=', sourceConfig.channel)
        .where('assortment', '=', sourceConfig.assortment)
        .where('boundary_version', '=', sourceConfig.boundaryVersion)
        .orderBy('id', 'desc')
        .forUpdate()
        .executeTakeFirst();
      if (!scope) throw new DailyError('CONFIG_DRIFT', `reviewed scope is not provisioned for ${key}`);
      const policy = await trx
        .selectFrom('source_policy')
        .select('id')
        .where('source_id', '=', source.id)
        .where('version', '=', sourceConfig.policyVersion)
        .executeTakeFirst();
      if (!policy) throw new DailyError('CONFIG_DRIFT', `reviewed policy is not provisioned for ${key}`);

      const today = await localDateAt(trx, ctx.config.market.tz, now);
      if (start < today) {
        throw new DailyError('RETROACTIVE_ENROLLMENT', `enrollment start ${start} is before current local date ${today}`);
      }
      const { boundary, boundaryDigest } = ctx.config.boundary(key);
      const existingSameStart = await trx
        .selectFrom('daily_enrollment')
        .select([
          'id',
          'scope_id',
          'boundary_digest',
          'timezone',
          'policy_id',
          sql<string>`to_char(opens_local, 'HH24:MI:SS')`.as('opens_local'),
          sql<string | null>`case when ends_before is null then null else to_char(ends_before, 'YYYY-MM-DD') end`.as('ends_before'),
        ])
        .where('scope_id', '=', scope.id)
        .where('starts_on', '=', start)
        .executeTakeFirst();
      if (existingSameStart) {
        if (
          existingSameStart.ends_before === endBefore &&
          existingSameStart.boundary_digest === boundaryDigest &&
          existingSameStart.policy_id === policy.id &&
          existingSameStart.timezone === ctx.config.market.tz &&
          existingSameStart.opens_local === opensLocal
        ) {
          items.push({
            sourceKey: key,
            status: 'already_enrolled',
            enrollmentId: existingSameStart.id,
            scopeId: scope.id,
            policyId: policy.id,
            boundaryDigest,
            startsOn: start,
            endsBefore: endBefore,
            decisionId: null,
          });
          continue;
        }
        throw new DailyError('OVERLAPPING_ENROLLMENT', `enrollment already exists for ${key} starting ${start} with different content`);
      }
      const overlap = await sql<{ id: string }>`
        select e.id::text
        from daily_enrollment e
        join scope s on s.id = e.scope_id
        join source src on src.id = s.source_id
        join market m on m.id = s.market_id
        where src.key = ${sourceConfig.sourceKey}
          and m.key = ${ctx.config.market.key}
          and s.locale = ${sourceConfig.locale}
          and s.channel = ${sourceConfig.channel}
          and daterange(e.starts_on, coalesce(e.ends_before, 'infinity'::date), '[)')
              && daterange(${start}::date, coalesce(${endBefore as string | null}::date, 'infinity'::date), '[)')
        limit 1
      `.execute(trx);
      if (overlap.rows[0]) {
        throw new DailyError('OVERLAPPING_ENROLLMENT', `enrollment overlaps existing interval ${overlap.rows[0].id} for ${key}`);
      }
      const inserted = await trx
        .insertInto('daily_enrollment')
        .values({
          scope_id: scope.id,
          policy_id: policy.id,
          starts_on: start,
          ends_before: endBefore,
          timezone: ctx.config.market.tz,
          opens_local: opensLocal,
          boundary_digest: boundaryDigest,
          boundary: boundary as unknown as never,
          adapter_build: boundary.adapterBuild,
          rules_version: boundary.rulesVersion,
          catalog_version: boundary.catalogVersion,
          created_by: actor,
          reason,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const decision = await trx
        .insertInto('ledger_decision')
        .values({
          action: 'enroll',
          actor,
          reason,
          decided_at: now,
          source_id: source.id,
          enrollment_id: inserted.id,
          prior_interpretation_id: null,
          new_interpretation_id: null,
          prior_publication_id: null,
          new_publication_id: null,
          expected_publication_id: null,
          detail: {
            startsOn: start,
            endsBefore: endBefore,
            boundaryDigest,
            comparisonDigest: boundary.comparisonDigest,
            timezone: ctx.config.market.tz,
            opensLocal,
          },
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      items.push({
        sourceKey: key,
        status: 'enrolled',
        enrollmentId: inserted.id,
        scopeId: scope.id,
        policyId: policy.id,
        boundaryDigest,
        startsOn: start,
        endsBefore: endBefore,
        decisionId: decision.id,
      });
    }
    return {
      status: items.every((item) => item.status === 'already_enrolled') ? ('already_enrolled' as const) : ('enrolled' as const),
      ledgerId,
      items,
    };
  });
}

export async function endEnrollment(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    enrollmentId: string;
    endBefore: string;
    actor: string;
    reason: string;
  },
): Promise<{
  status: 'ended' | 'already_ended';
  ledgerId: string;
  enrollmentId: string;
  decisionId: string | null;
  priorEndsBefore: string | null;
  endsBefore: string;
}> {
  const enrollmentId = requireBigintId(input.enrollmentId, '--id');
  const endBefore = parseIsoDateStrict(input.endBefore, '--end-before');
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  const now = await ctx.clock.wall();

  return session.transaction(async (trx) => {
    await assertContextProfile(trx, ctx);
    const pre = await trx
      .selectFrom('daily_enrollment')
      .select(['id', 'scope_id'])
      .where('id', '=', enrollmentId)
      .executeTakeFirst();
    if (!pre) throw new DailyError('NOT_ENROLLED', `enrollment not found: ${enrollmentId}`);
    await trx.selectFrom('scope').select('id').where('id', '=', pre.scope_id).forUpdate().executeTakeFirstOrThrow();
    const enrollment = await trx
      .selectFrom('daily_enrollment')
      .select([
        'id',
        'scope_id',
        'timezone',
        'boundary_digest',
        sql<string>`to_char(starts_on, 'YYYY-MM-DD')`.as('starts_on'),
        sql<string | null>`case when ends_before is null then null else to_char(ends_before, 'YYYY-MM-DD') end`.as('ends_before'),
      ])
      .where('id', '=', enrollmentId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (endBefore <= enrollment.starts_on) {
      throw new DailyError('INVALID_USAGE', '--end-before must retain at least one local date');
    }
    if (enrollment.ends_before === endBefore) {
      const existingDecision = await trx
        .selectFrom('ledger_decision')
        .select('id')
        .where('enrollment_id', '=', enrollment.id)
        .where('action', '=', 'end_enrollment')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      return {
        status: 'already_ended' as const,
        ledgerId: session.ledgerId,
        enrollmentId: enrollment.id,
        decisionId: existingDecision?.id ?? null,
        priorEndsBefore: enrollment.ends_before,
        endsBefore: endBefore,
      };
    }
    if (enrollment.ends_before !== null && endBefore >= enrollment.ends_before) {
      throw new DailyError('INVALID_USAGE', 'only prospective shortening of the current exclusive end is permitted');
    }
    const today = await localDateAt(trx, enrollment.timezone, now);
    if (endBefore <= today) {
      throw new DailyError('RETROACTIVE_ENROLLMENT', `--end-before must be strictly later than current local date ${today}`);
    }
    const futureAttempt = await trx
      .selectFrom('run')
      .select('id')
      .where('enrollment_id', '=', enrollment.id)
      .where('local_date', '>=', endBefore)
      .limit(1)
      .executeTakeFirst();
    if (futureAttempt) {
      throw new DailyError('HAS_FUTURE_ATTEMPTS', 'cannot retire dates with existing attempts');
    }
    await trx
      .updateTable('daily_enrollment')
      .set({ ends_before: endBefore })
      .where('id', '=', enrollment.id)
      .executeTakeFirstOrThrow();
    const source = await trx
      .selectFrom('scope')
      .innerJoin('source', 'source.id', 'scope.source_id')
      .select('source.id')
      .where('scope.id', '=', enrollment.scope_id)
      .executeTakeFirstOrThrow();
    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'end_enrollment',
        actor,
        reason,
        decided_at: now,
        source_id: source.id,
        enrollment_id: enrollment.id,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: {
          priorEndsBefore: enrollment.ends_before,
          endsBefore: endBefore,
          effectiveDate: endBefore,
          prospectiveEffectiveInstant: now.toISOString(),
          timezone: enrollment.timezone,
        },
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      status: 'ended' as const,
      ledgerId: session.ledgerId,
      enrollmentId: enrollment.id,
      decisionId: decision.id,
      priorEndsBefore: enrollment.ends_before,
      endsBefore: endBefore,
    };
  });
}

export interface DisableResult {
  status: 'disabled' | 'already_disabled';
  ledgerId: string;
  profile: 'live' | 'simulation';
  sourceKey: string;
  enabled: false;
  changed: boolean;
  decisionId: string | null;
  decidedAt: string | null;
}

/**
 * Independent safety disable: short standalone connection transaction, no writer advisory lock,
 * locks only its own source row. Existing suspension start is not reset by repeated disables.
 */
export async function disableSourceStandalone(
  connectionString: string,
  input: { sourceKey: string; actor: string; reason: string; decidedAt?: Date },
): Promise<DisableResult> {
  const sourceKey = requireNonBlank(input.sourceKey, '--source');
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  return withStandaloneTransaction(
    connectionString,
    async (query) => {
      const identity = await query<{ ledger_id: string; profile: string }>(
        `select ledger_id::text, profile from ledger_identity where singleton and schema_contract = $1`,
        [LEDGER_SCHEMA_CONTRACT],
      );
      const profile = identity.rows[0]?.profile;
      const ledgerId = identity.rows[0]?.ledger_id ?? '';
      if (profile !== 'live' && profile !== 'simulation') {
        throw new DailyError('WRONG_PROFILE', `ledger profile is '${profile ?? 'missing'}'; disable requires live or simulation`);
      }
      const sourceResult = await query<{ id: string; enabled: boolean; homepage: string }>(
        `select id::text, enabled, homepage from source where key = $1 for update`,
        [sourceKey],
      );
      const source = sourceResult.rows[0];
      if (!source) throw new DailyError('UNKNOWN_SOURCE', `unknown source: ${sourceKey}`);
      if (!source.enabled) {
        const latest = await query<{ id: string; decided_at: Date }>(
          `select id::text, decided_at from ledger_decision
           where source_id = $1::bigint and action = 'disable' order by decided_at desc, id desc limit 1`,
          [source.id],
        );
        return {
          status: 'already_disabled' as const,
          ledgerId,
          profile,
          sourceKey,
          enabled: false as const,
          changed: false,
          decisionId: latest.rows[0]?.id ?? null,
          decidedAt: latest.rows[0]?.decided_at ? new Date(latest.rows[0].decided_at).toISOString() : null,
        };
      }
      const decision = await query<{ id: string; decided_at: Date }>(
        `insert into ledger_decision(action, actor, reason, source_id, detail, decided_at)
         values ('disable', $1, $2, $3::bigint, $4::jsonb, coalesce($5::timestamptz, clock_timestamp()))
         returning id::text, decided_at`,
        [
          actor,
          reason,
          source.id,
          JSON.stringify({ sourceKey, homepageOrigin: new URL(source.homepage).origin }),
          input.decidedAt ? input.decidedAt.toISOString() : null,
        ],
      );
      await query(`update source set enabled = false where id = $1::bigint`, [source.id]);
      const row = decision.rows[0];
      if (!row) throw new DailyError('INTERNAL_ERROR', 'disable decision insert failed');
      return {
        status: 'disabled' as const,
        ledgerId,
        profile,
        sourceKey,
        enabled: false as const,
        changed: true,
        decisionId: row.id,
        decidedAt: new Date(row.decided_at).toISOString(),
      };
    },
    { lockTimeoutMs: 5000 },
  );
}

export async function enableSource(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    sourceKey: string;
    expectedDisableId: string;
    actor: string;
    reason: string;
  },
): Promise<{
  status: 'enabled' | 'already_enabled';
  ledgerId: string;
  sourceKey: string;
  enabled: true;
  changed: boolean;
  decisionId: string | null;
}> {
  const sourceKey = requireNonBlank(input.sourceKey, '--source');
  const expectedDisableId = requireBigintId(input.expectedDisableId, '--expected-disable-id');
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  const config = ctx.config.sources[sourceKey as ReviewedSourceKey];
  if (!config) throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${sourceKey}`);
  const now = await ctx.clock.wall();

  return session.transaction(async (trx) => {
    await assertContextProfile(trx, ctx);
    const source = await trx
      .selectFrom('source')
      .select(['id', 'enabled', 'store_name', 'homepage'])
      .where('key', '=', sourceKey)
      .forUpdate()
      .executeTakeFirst();
    if (!source) throw new DailyError('CONFIG_DRIFT', `source ${sourceKey} is not provisioned`);
    if (source.store_name !== config.storeName || source.homepage !== config.homepage) {
      throw new DailyError('CONFIG_DRIFT', `source ${sourceKey} metadata drifted from reviewed config`);
    }
    const policy = await trx
      .selectFrom('source_policy')
      .select(['id', 'rights', 'trust_class'])
      .where('source_id', '=', source.id)
      .where('version', '=', config.policyVersion)
      .executeTakeFirst();
    if (!policy || policy.rights !== config.rights || policy.trust_class !== config.trustClass) {
      throw new DailyError('CONFIG_DRIFT', `source ${sourceKey} current policy validation failed`);
    }
    const latestDisable = await trx
      .selectFrom('ledger_decision')
      .select('id')
      .where('source_id', '=', source.id)
      .where('action', '=', 'disable')
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (!latestDisable || latestDisable.id !== expectedDisableId) {
      throw new DailyError('STALE_PREDECESSOR', '--expected-disable-id is not the latest disable decision');
    }
    if (source.enabled) {
      return {
        status: 'already_enabled' as const,
        ledgerId: session.ledgerId,
        sourceKey,
        enabled: true as const,
        changed: false,
        decisionId: null,
      };
    }
    await trx.updateTable('source').set({ enabled: true }).where('id', '=', source.id).executeTakeFirstOrThrow();
    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'enable',
        actor,
        reason,
        decided_at: now,
        source_id: source.id,
        enrollment_id: null,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: { expectedDisableId, priorEnabled: false },
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      status: 'enabled' as const,
      ledgerId: session.ledgerId,
      sourceKey,
      enabled: true as const,
      changed: true,
      decisionId: decision.id,
    };
  });
}

export function reviewedOriginForSource(sourceKey: string): string {
  return originFor(sourceKey);
}

export async function clearOrigin(
  session: WriterSession,
  ctx: DailyContext,
  input: {
    sourceKey: string;
    expectedBlockedAt: string;
    actor: string;
    reason: string;
  },
): Promise<{
  status: 'cleared';
  sourceKey: string;
  origin: string;
  decisionId: string;
  priorBlockedAt: string;
  priorBlockReason: string | null;
  nextAllowedAt: string | null;
  linkedReservationIds: string[];
}> {
  const sourceKey = requireNonBlank(input.sourceKey, '--source');
  const sourceConfig = ctx.config.sources[sourceKey as ReviewedSourceKey];
  if (!sourceConfig) throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${sourceKey}`);
  const expectedRaw = requireNonBlank(input.expectedBlockedAt, '--expected-blocked-at');
  const expectedDate = new Date(expectedRaw);
  if (Number.isNaN(expectedDate.getTime())) throw new DailyError('INVALID_USAGE', '--expected-blocked-at must be an ISO instant');
  const actor = requireNonBlank(input.actor, '--actor');
  const reason = requireNonBlank(input.reason, '--reason');
  const origin = new URL(sourceConfig.homepage).origin;
  if (origin !== reviewedOriginForSource(sourceKey)) {
    throw new DailyError('CONFIG_DRIFT', 'source origin is not the reviewed origin');
  }
  const now = await ctx.clock.wall();

  return session.transaction(async (trx) => {
    await assertContextProfile(trx, ctx);
    const source = await trx.selectFrom('source').select('id').where('key', '=', sourceKey).executeTakeFirst();
    if (!source) throw new DailyError('CONFIG_DRIFT', `source ${sourceKey} is not provisioned`);
    const safetyResult = await sql<{
      origin: string;
      blocked_at: Date | null;
      block_reason: string | null;
      next_allowed_text: string | null;
    }>`
      select origin,
        case when blocked_at = '-infinity'::timestamptz then null else blocked_at end as blocked_at,
        block_reason,
        case when next_allowed_at = '-infinity'::timestamptz then null
             else to_char(next_allowed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end as next_allowed_text
      from origin_safety where origin = ${origin} for update
    `.execute(trx);
    const safety = safetyResult.rows[0];
    if (!safety || safety.blocked_at === null) {
      throw new DailyError('NOT_BLOCKED', `origin ${origin} is not currently blocked`);
    }
    const blockedMs = new Date(safety.blocked_at).getTime();
    if (blockedMs !== expectedDate.getTime()) {
      throw new DailyError('STALE_PREDECESSOR', '--expected-blocked-at no longer matches the current block');
    }
    const linked = await sql<{ id: string }>`
      select id::text from dispatch_event
      where origin = ${origin} and phase = 'outcome' and outcome = 'unknown'
      order by id
    `.execute(trx);
    const linkedReservationIds = linked.rows.map((row) => row.id);
    await trx
      .updateTable('origin_safety')
      .set({ blocked_at: null, block_reason: null, updated_at: now })
      .where('origin', '=', origin)
      .executeTakeFirstOrThrow();
    const decision = await trx
      .insertInto('ledger_decision')
      .values({
        action: 'origin_clear',
        actor,
        reason,
        decided_at: now,
        source_id: source.id,
        enrollment_id: null,
        prior_interpretation_id: null,
        new_interpretation_id: null,
        prior_publication_id: null,
        new_publication_id: null,
        expected_publication_id: null,
        detail: {
          origin,
          priorBlockedAt: new Date(safety.blocked_at).toISOString(),
          priorBlockReason: safety.block_reason,
          linkedReservationIds,
          nextAllowedAt: safety.next_allowed_text,
        },
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      status: 'cleared' as const,
      sourceKey,
      origin,
      decisionId: decision.id,
      priorBlockedAt: new Date(safety.blocked_at).toISOString(),
      priorBlockReason: safety.block_reason,
      nextAllowedAt: safety.next_allowed_text,
      linkedReservationIds,
    };
  });
}

export function assertReviewedSourceKey(value: string, allowed?: readonly string[]): ReviewedSourceKey {
  const keys = allowed ?? ALL_REVIEWED_SOURCE_KEYS;
  if (!(keys as readonly string[]).includes(value)) {
    throw new DailyError('INVALID_USAGE', `unknown source key: ${value}`);
  }
  return value as ReviewedSourceKey;
}

export type { ReviewedBoundary };
