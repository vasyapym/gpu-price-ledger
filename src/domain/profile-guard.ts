import { sql, type Transaction } from 'kysely';
import type { Db, Database } from '../db.js';
import { migrateToLatest } from '../db/migrate.js';
import { DailyError } from './errors.js';
import { marketFor } from '../markets.js';
import { sourceKeysFor } from '../sources/registry.js';
import { marketIdentity, type MarketConfig } from './market-config.js';
import { REVIEWED_SAFETY_POLICY, type SafetyPolicy } from './reviewed-config.js';

/** Replaceable guard used by the read-only live serve path. */
export interface DatabaseProfileGuard {
  assertOperationalDatabase(db: Db): Promise<void>;
}

export type LedgerProfile = 'unclassified' | 'fixture' | 'simulation' | 'live';

export interface LedgerIdentity {
  ledgerId: string;
  profile: LedgerProfile;
  schemaContract: number;
  initializedAt: Date | null;
  initializedBy: string | null;
  provisionDigest: string | null;
}

export const SYNTHETIC_FIXTURE_SOURCE_KEY = 'demo-mall';
export const FIXTURE_BOOTSTRAP_ACTOR = 'fixture-bootstrap';
export const LEDGER_SCHEMA_CONTRACT = 2;
export const V1_LEDGER =
  'V1_LEDGER: schema contract 1. Run an initialized v1 ledger from the ledger-v1 tag; an empty one needs npm run migrate first.';

type Executor = Db | Transaction<Database>;

async function readIdentity(db: Executor): Promise<LedgerIdentity | null> {
  const exists = await sql<{ ok: boolean }>`
    select to_regclass('ledger_identity') is not null as ok
  `.execute(db);
  if (exists.rows[0]?.ok !== true) return null;
  const row = await sql<{
    ledger_id: string;
    profile: LedgerProfile;
    schema_contract: number;
    initialized_at: Date | null;
    initialized_by: string | null;
    provision_digest: string | null;
  }>`select ledger_id::text, profile, schema_contract, initialized_at, initialized_by, provision_digest
      from ledger_identity where singleton`.execute(db);
  const found = row.rows[0];
  if (!found) return null;
  return {
    ledgerId: found.ledger_id,
    profile: found.profile,
    schemaContract: Number(found.schema_contract),
    initializedAt: found.initialized_at ? new Date(found.initialized_at) : null,
    initializedBy: found.initialized_by,
    provisionDigest: found.provision_digest,
  };
}

export async function getLedgerIdentity(db: Executor): Promise<LedgerIdentity> {
  const identity = await readIdentity(db);
  if (!identity) {
    throw new Error('Database is not initialized (ledger schema missing); run migrations first.');
  }
  if (identity.schemaContract === 1) throw new DailyError('CONFIG_DRIFT', V1_LEDGER);
  if (identity.schemaContract !== LEDGER_SCHEMA_CONTRACT) {
    throw new Error(`Unsupported ledger schema contract ${identity.schemaContract}`);
  }
  return identity;
}

export async function assertFixtureLedger(db: Executor): Promise<LedgerIdentity> {
  const identity = await getLedgerIdentity(db);
  if (identity.profile !== 'fixture') {
    throw new Error(
      `Fixture write refused: ledger profile is '${identity.profile}', not 'fixture'.`,
    );
  }
  return identity;
}

/**
 * Fixture bootstrap: migrate then explicitly classify a fresh disposable database as fixture.
 * Generic migrateToLatest intentionally never classifies anything.
 */
export async function migrateFixtureDatabase(db: Db, migrationsDir: string): Promise<string[]> {
  const applied = await migrateToLatest(db, migrationsDir);
  const identity = await getLedgerIdentity(db);
  if (identity.profile === 'fixture') return applied;
  if (identity.profile !== 'unclassified') {
    throw new Error(`Cannot bootstrap fixture ledger over profile '${identity.profile}'.`);
  }
  await db.transaction().execute(async (trx) => {
    await sql`
      update ledger_identity
      set profile = 'fixture', initialized_at = date_trunc('milliseconds', clock_timestamp()),
          initialized_by = ${FIXTURE_BOOTSTRAP_ACTOR}
      where singleton and profile = 'unclassified'
    `.execute(trx);
  });
  const after = await getLedgerIdentity(db);
  if (after.profile !== 'fixture') throw new Error('fixture bootstrap failed to classify ledger');
  return applied;
}

export async function assertLedgerProfile(
  db: Executor,
  expected: LedgerProfile,
): Promise<LedgerIdentity> {
  const identity = await getLedgerIdentity(db);
  if (identity.profile !== expected) {
    throw new Error(`Ledger profile is '${identity.profile}', expected '${expected}'.`);
  }
  return identity;
}

export type OperationalGuardInput =
  | MarketConfig
  | { marketKey?: string; deploymentKey?: string }
  | undefined;

export const V1_DEPLOYMENT_MESSAGE =
  'ru-moscow-r5 is a v1 deployment; KNS is in ru-moscow; use the ledger-v1 tag';

export function resolveGuardMarket(input: OperationalGuardInput): {
  market: ReturnType<typeof marketFor>;
  provisionDigest: string;
  sourceKeys: readonly string[];
} {
  if (input && typeof input === 'object' && 'sources' in input && 'market' in input) {
    const config = input as MarketConfig;
    const market = marketFor(config.marketKey);
    return {
      market,
      provisionDigest: marketIdentity(market, config.safetyPolicy),
      sourceKeys: sourceKeysFor(config.marketKey),
    };
  }
  const raw = input as { marketKey?: string; deploymentKey?: string } | undefined;
  const marketKey =
    raw?.marketKey !== undefined
      ? raw.marketKey
      : raw?.deploymentKey === 'us-online'
        ? 'us-online'
        : 'ru-moscow';
  if (raw?.deploymentKey !== undefined && raw.deploymentKey !== marketKey) {
    throw new DailyError('V1_DEPLOYMENT', V1_DEPLOYMENT_MESSAGE);
  }
  const market = marketFor(marketKey);
  const safetyPolicy: SafetyPolicy = REVIEWED_SAFETY_POLICY;
  return {
    market,
    provisionDigest: marketIdentity(market, safetyPolicy),
    sourceKeys: sourceKeysFor(market.key),
  };
}

/**
 * Operational guard for the read-only live serve path. Startup is read-only and never provisions.
 * Binds the selected reviewed deployment market/source set and provision digest.
 */
export function createInitialDatabaseProfileGuard(input?: OperationalGuardInput): DatabaseProfileGuard {
  const expected = resolveGuardMarket(input);
  return {
    async assertOperationalDatabase(db: Db): Promise<void> {
      const identity = await getLedgerIdentity(db);
      if (identity.profile !== 'live') {
        throw new Error(
          `Refusing operational database: ledger profile is '${identity.profile}', not 'live'; provision explicitly.`,
        );
      }
      if (!identity.provisionDigest) {
        throw new Error('Refusing operational database: live ledger has no provision digest.');
      }
      if (identity.provisionDigest !== expected.provisionDigest) {
        throw new Error(
          `Refusing operational database: live ledger provision digest differs from reviewed ${expected.market.key} market.`,
        );
      }

      const sources = await db.selectFrom('source').select(['id', 'key', 'homepage']).orderBy('key').execute();
      const keys = sources.map((row) => row.key);
      const unexpected = keys.filter((key) => !expected.sourceKeys.includes(key));
      if (unexpected.length > 0) {
        throw new Error(
          `Refusing operational database: unexpected sources ${unexpected.join(',')}; expected subset of ${expected.sourceKeys.join(',')}.`,
        );
      }
      const market = await db
        .selectFrom('market')
        .select(['key', 'country', 'region', 'display_name', 'tz'])
        .where('key', '=', expected.market.key)
        .executeTakeFirst();
      if (
        !market ||
        market.country !== expected.market.country ||
        market.region !== expected.market.region ||
        market.display_name !== expected.market.displayName ||
        market.tz !== expected.market.tz
      ) {
        throw new Error(
          `Refusing operational database: reviewed ${expected.market.key} market missing or drifted.`,
        );
      }
      for (const source of sources) {
        const policy = await db
          .selectFrom('source_policy')
          .innerJoin('scope', 'scope.source_id', 'source_policy.source_id')
          .select(['source_policy.id', 'scope.id as scopeId'])
          .where('source_policy.source_id', '=', source.id)
          .executeTakeFirst();
        if (!policy) {
          throw new Error(`Refusing operational database: source ${source.key} lacks policy/scope.`);
        }
      }

      const checks = await sql<{
        non_live_runs: number;
        enrollmentless_runs: number;
        bad_publications: number;
        cross_run_evidence: number;
      }>`
        select
          (select count(*) from run where acquisition_origin <> 'live_http')::int as non_live_runs,
          (select count(*) from run where acquisition_origin = 'live_http'
             and (enrollment_id is null or local_date is null))::int as enrollmentless_runs,
          (select count(*) from publication p
             join interpretation i on i.id = p.interpretation_id
             join run r on r.id = i.run_id
             where r.acquisition_origin <> 'live_http' or r.enrollment_id is null)::int as bad_publications,
          (select count(*) from stage_evidence se
             join stage s on s.id = se.stage_id
             join interpretation i on i.id = s.interpretation_id
             join run r on r.id = i.run_id
             join capture c on c.id = se.capture_id
             where r.acquisition_origin = 'live_http' and c.run_id <> i.run_id)::int as cross_run_evidence
      `.execute(db);
      const row = checks.rows[0];
      if (!row) throw new Error('Refusing operational database: guard check failed.');
      if (Number(row.non_live_runs) > 0) throw new Error('Refusing operational database: non-live run present.');
      if (Number(row.enrollmentless_runs) > 0) throw new Error('Refusing operational database: enrollment-less live run present.');
      if (Number(row.bad_publications) > 0) throw new Error('Refusing operational database: publication lacks valid live run.');
      if (Number(row.cross_run_evidence) > 0) throw new Error('Refusing operational database: cross-run live evidence present.');
    },
  };
}
