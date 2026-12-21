import path from 'node:path';
import { closeDb, createDb, type Db } from '../db.js';
import {
  ACTIVE_MARKET_CONTRIBUTORS,
  REVIEWED_MARKET_KEYS,
  isReviewedDeploymentKey,
  loadReviewedConfig,
  ORIGINAL_DEPLOYMENT_BY_MARKET,
  resolveReviewedDeploymentSelector,
  resolveReviewedMarketKey,
  reviewedDescriptorForDeployment,
  type ReviewedConfig,
  type ReviewedDeploymentKey,
  type ReviewedMarketKey,
} from '../domain/reviewed-config.js';
import {
  composeMarketProjection,
  loadContributorSnapshot,
  type ContributorSnapshot,
  type ContributorSnapshotOutcome,
  type MarketProjection,
  type MarketProjectionOutcome,
} from './market-projection.js';
import { loadManualOffers, manualOffersSnapshot } from './manual-offers.js';

/** Public sheet order: United States first, Moscow second, independent of selector direction. */
export const PUBLIC_SHEET_MARKET_ORDER: readonly ReviewedMarketKey[] = ['us-online', 'ru-moscow'];

export type CombinedProjectionFailureCode =
  | 'DATABASE_URL_REQUIRED'
  | 'DATABASE_URL_INVALID'
  | 'COUNTERPART_DATABASE_URL_REQUIRED'
  | 'COUNTERPART_DATABASE_URL_INVALID'
  | 'PRIMARY_DATABASE_URL_REQUIRED'
  | 'PRIMARY_DATABASE_URL_INVALID'
  | 'RU_SUPPLEMENT_DATABASE_URL_REQUIRED'
  | 'RU_SUPPLEMENT_DATABASE_URL_INVALID'
  | 'DEPLOYMENT_NOT_PUBLIC_CONTRIBUTOR'
  | 'ACTIVE_CONTRIBUTOR_CONFIG_INVALID'
  | 'MARKET_PROJECTION_FAILED';

export type CombinedProjectionOutcome =
  | {
      readonly status: 'ready';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly markets: readonly [MarketProjection, MarketProjection];
    }
  | {
      readonly status: 'not-ready';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly markets: readonly MarketProjectionOutcome[];
    }
  | {
      readonly status: 'failed';
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly code: CombinedProjectionFailureCode;
      readonly markets: readonly MarketProjectionOutcome[];
    };

const DATABASE_URL_PATTERN = /^postgres(?:ql)?:\/\//i;

export type ActiveContributorMap = Readonly<
  Partial<Record<ReviewedMarketKey, readonly ReviewedDeploymentKey[]>>
>;

export type ContributorConnectionRole = 'selected' | 'other' | 'primary' | 'ruSupplement';

export interface CombinedConnectionPlan {
  readonly deploymentKey: ReviewedDeploymentKey;
  readonly marketKey: ReviewedMarketKey;
  readonly activeContributors: Readonly<Record<ReviewedMarketKey, readonly ReviewedDeploymentKey[]>>;
  readonly urls: Readonly<Record<ReviewedDeploymentKey, string>>;
}

export type ConnectionPlanResult =
  | { readonly ok: true; readonly plan: CombinedConnectionPlan }
  | {
      readonly ok: false;
      readonly selectedMarketKey: ReviewedMarketKey;
      readonly code: CombinedProjectionFailureCode;
      readonly message: string;
    };

export function validateDatabaseUrls(
  databaseUrl: string | null | undefined,
  otherDatabaseUrl: string | null | undefined,
): { ok: true; databaseUrl: string; otherDatabaseUrl: string } | { ok: false; code: CombinedProjectionFailureCode; message: string } {
  const primary = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
  if (!primary) {
    return { ok: false, code: 'DATABASE_URL_REQUIRED', message: 'DATABASE_URL is required for the combined public sheet' };
  }
  if (!DATABASE_URL_PATTERN.test(primary)) {
    return { ok: false, code: 'DATABASE_URL_INVALID', message: 'DATABASE_URL is not a valid PostgreSQL URL' };
  }
  const counterpart = typeof otherDatabaseUrl === 'string' ? otherDatabaseUrl.trim() : '';
  if (!counterpart) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_REQUIRED',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL is required for the combined public sheet',
    };
  }
  if (!DATABASE_URL_PATTERN.test(counterpart)) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_INVALID',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL is not a valid PostgreSQL URL',
    };
  }
  if (counterpart === primary) {
    return {
      ok: false,
      code: 'COUNTERPART_DATABASE_URL_INVALID',
      message: 'GPU_LEDGER_OTHER_DATABASE_URL must name the counterpart deployment, not the selected deployment',
    };
  }
  return { ok: true, databaseUrl: primary, otherDatabaseUrl: counterpart };
}

function counterpartMarketKey(selectedMarketKey: ReviewedMarketKey): ReviewedMarketKey {
  const others = REVIEWED_MARKET_KEYS.filter((key) => key !== selectedMarketKey);
  if (others.length !== 1) {
    throw new Error('CONFIG_DRIFT: exactly two reviewed markets are required for a combined projection');
  }
  return others[0]!;
}

function resolveActiveContributors(input: ActiveContributorMap | undefined): {
  ok: true;
  active: Readonly<Record<ReviewedMarketKey, readonly ReviewedDeploymentKey[]>>;
} | { ok: false; message: string } {
  const active = {} as Record<ReviewedMarketKey, readonly ReviewedDeploymentKey[]>;
  for (const marketKey of REVIEWED_MARKET_KEYS) {
    const raw = input?.[marketKey] ?? ACTIVE_MARKET_CONTRIBUTORS[marketKey];
    const seen = new Set<string>();
    const list: ReviewedDeploymentKey[] = [];
    for (const key of raw) {
      if (!isReviewedDeploymentKey(key)) {
        return { ok: false, message: `unknown active contributor deployment: ${String(key)}` };
      }
      if (seen.has(key)) return { ok: false, message: `duplicate active contributor deployment: ${key}` };
      seen.add(key);
      if (reviewedDescriptorForDeployment(key).marketKey !== marketKey) {
        return { ok: false, message: `active contributor ${key} does not belong to market ${marketKey}` };
      }
      list.push(key);
    }
    if (list.length === 0) {
      return { ok: false, message: `market ${marketKey} needs at least its original contributor` };
    }
    const original = ORIGINAL_DEPLOYMENT_BY_MARKET[marketKey];
    if (!list.includes(original)) {
      return { ok: false, message: `market ${marketKey} active contributors must include its original ${original}` };
    }
    active[marketKey] = list;
  }
  return { ok: true, active };
}

function requiredRoleForContributor(
  deploymentKey: ReviewedDeploymentKey,
  selectedDeploymentKey: ReviewedDeploymentKey,
  selectedMarketKey: ReviewedMarketKey,
): ContributorConnectionRole {
  if (deploymentKey === selectedDeploymentKey) return 'selected';
  if (deploymentKey === 'ru-moscow-r5') return 'ruSupplement';
  if (deploymentKey === selectedMarketKey) return 'primary';
  return 'other';
}

/**
 * Resolve the closed deployment selector and required connection URLs. No fourth connection
 * exists: only the selected deployment, the opposite market original, the same-market original
 * required by a selected supplement, and an active non-selected Moscow supplement are mapped.
 */
export function resolveCombinedConnectionPlan(input: {
  databaseUrl: string | null | undefined;
  marketKey?: string | null | undefined;
  deploymentKey?: string | null | undefined;
  otherDatabaseUrl: string | null | undefined;
  primaryDatabaseUrl?: string | null | undefined;
  ruSupplementDatabaseUrl?: string | null | undefined;
  activeContributors?: ActiveContributorMap;
}): ConnectionPlanResult {
  const selection = resolveReviewedDeploymentSelector({
    market: input.marketKey,
    deployment: input.deploymentKey,
  });
  const resolvedActive = resolveActiveContributors(input.activeContributors);
  if (!resolvedActive.ok) {
    return {
      ok: false,
      selectedMarketKey: selection.marketKey,
      code: 'ACTIVE_CONTRIBUTOR_CONFIG_INVALID',
      message: `active public contributors are invalid: ${resolvedActive.message}`,
    };
  }
  const active = resolvedActive.active;
  if (!active[selection.marketKey].includes(selection.deploymentKey)) {
    return {
      ok: false,
      selectedMarketKey: selection.marketKey,
      code: 'DEPLOYMENT_NOT_PUBLIC_CONTRIBUTOR',
      message: `deployment ${selection.deploymentKey} is not in the reviewed public contributor set`,
    };
  }

  const requiredRoles = new Map<ReviewedDeploymentKey, ContributorConnectionRole>();
  for (const marketKey of REVIEWED_MARKET_KEYS) {
    for (const deploymentKey of active[marketKey]) {
      requiredRoles.set(
        deploymentKey,
        requiredRoleForContributor(deploymentKey, selection.deploymentKey, selection.marketKey),
      );
    }
  }

  const rawSelected = typeof input.databaseUrl === 'string' ? input.databaseUrl.trim() : '';
  const rawOther = typeof input.otherDatabaseUrl === 'string' ? input.otherDatabaseUrl.trim() : '';
  const rawPrimary = typeof input.primaryDatabaseUrl === 'string' ? input.primaryDatabaseUrl.trim() : '';
  const rawSupplement =
    typeof input.ruSupplementDatabaseUrl === 'string' ? input.ruSupplementDatabaseUrl.trim() : '';

  const roleValue: Record<ContributorConnectionRole, string> = {
    selected: rawSelected,
    other: rawOther,
    primary: rawPrimary,
    ruSupplement: rawSupplement,
  };
  const roleCodes: Record<
    ContributorConnectionRole,
    { required: CombinedProjectionFailureCode; invalid: CombinedProjectionFailureCode; name: string }
  > = {
    selected: {
      required: 'DATABASE_URL_REQUIRED',
      invalid: 'DATABASE_URL_INVALID',
      name: 'DATABASE_URL',
    },
    other: {
      required: 'COUNTERPART_DATABASE_URL_REQUIRED',
      invalid: 'COUNTERPART_DATABASE_URL_INVALID',
      name: 'GPU_LEDGER_OTHER_DATABASE_URL',
    },
    primary: {
      required: 'PRIMARY_DATABASE_URL_REQUIRED',
      invalid: 'PRIMARY_DATABASE_URL_INVALID',
      name: 'GPU_LEDGER_PRIMARY_DATABASE_URL',
    },
    ruSupplement: {
      required: 'RU_SUPPLEMENT_DATABASE_URL_REQUIRED',
      invalid: 'RU_SUPPLEMENT_DATABASE_URL_INVALID',
      name: 'GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL',
    },
  };

  const usedRoles = [...new Set(requiredRoles.values())];
  for (const role of ['selected', 'other', 'primary', 'ruSupplement'] as const) {
    if (!usedRoles.includes(role)) continue;
    const value = roleValue[role];
    const codes = roleCodes[role];
    if (!value) {
      return {
        ok: false,
        selectedMarketKey: selection.marketKey,
        code: codes.required,
        message:
          role === 'selected'
            ? 'DATABASE_URL is required for the combined public sheet'
            : `${codes.name} is required for the combined public sheet`,
      };
    }
    if (!DATABASE_URL_PATTERN.test(value)) {
      return {
        ok: false,
        selectedMarketKey: selection.marketKey,
        code: codes.invalid,
        message:
          role === 'selected'
            ? 'DATABASE_URL is not a valid PostgreSQL URL'
            : `${codes.name} is not a valid PostgreSQL URL`,
      };
    }
  }
  const assigned = new Map<string, ContributorConnectionRole>();
  const urls = {} as Record<ReviewedDeploymentKey, string>;
  for (const deploymentKey of [...requiredRoles.keys()].sort()) {
    const role = requiredRoles.get(deploymentKey)!;
    const value = roleValue[role];
    const seenRole = assigned.get(value);
    if (seenRole !== undefined) {
      const codes = roleCodes[role];
      return {
        ok: false,
        selectedMarketKey: selection.marketKey,
        code: codes.invalid,
        message:
          role === 'other'
            ? 'GPU_LEDGER_OTHER_DATABASE_URL must name the counterpart deployment, not the selected deployment'
            : `${codes.name} must name a distinct deployment database`,
      };
    }
    assigned.set(value, role);
    urls[deploymentKey] = value;
  }
  return {
    ok: true,
    plan: {
      deploymentKey: selection.deploymentKey,
      marketKey: selection.marketKey,
      activeContributors: active,
      urls,
    },
  };
}

/**
 * Load combined market projections for the closed public contributor set. Each contributor uses
 * its own reviewed deployment config, repeatable-read snapshot, ledger identity and region rule.
 * Offers from contributors of one market are composed at a single historical market cut.
 */
export async function loadCombinedMarketProjections(input: {
  databaseUrl: string | null | undefined;
  marketKey?: string | null | undefined;
  deploymentKey?: string | null | undefined;
  otherDatabaseUrl: string | null | undefined;
  primaryDatabaseUrl?: string | null | undefined;
  ruSupplementDatabaseUrl?: string | null | undefined;
  activeContributors?: ActiveContributorMap;
  includeManualOffers?: boolean;
  rootDir?: string;
}): Promise<CombinedProjectionOutcome> {
  const selectedMarketKey = resolveReviewedMarketKey(input.marketKey);
  const planResult = resolveCombinedConnectionPlan(input);
  if (!planResult.ok) {
    return {
      status: 'failed',
      selectedMarketKey: planResult.selectedMarketKey,
      code: planResult.code,
      markets: [],
    };
  }
  const plan = planResult.plan;
  const rootOption = input.rootDir !== undefined ? { rootDir: input.rootDir } : {};

  const configs = new Map<ReviewedDeploymentKey, ReviewedConfig>();
  const loadConfig = async (deploymentKey: ReviewedDeploymentKey, marketKey: ReviewedMarketKey): Promise<ReviewedConfig> => {
    const cached = configs.get(deploymentKey);
    if (cached) return cached;
    const config = await loadReviewedConfig({ marketKey, deploymentKey, ...rootOption });
    configs.set(deploymentKey, config);
    return config;
  };

  const dbs = new Map<ReviewedDeploymentKey, Db>();
  try {
    for (const marketKey of REVIEWED_MARKET_KEYS) {
      for (const deploymentKey of plan.activeContributors[marketKey]) {
        await loadConfig(deploymentKey, marketKey);
        dbs.set(
          deploymentKey,
          createDb(plan.urls[deploymentKey], {
            connectionTimeoutMillis: 20000,
            queryTimeoutMillis: 30000,
          }),
        );
      }
    }

    const marketOutcomes: MarketProjectionOutcome[] = [];
    for (const marketKey of REVIEWED_MARKET_KEYS) {
      const originalDeployment = ORIGINAL_DEPLOYMENT_BY_MARKET[marketKey];
      const baseConfig = await loadConfig(originalDeployment, marketKey);
      const deployments = plan.activeContributors[marketKey];
      const outcomes: ContributorSnapshotOutcome[] = [];
      for (const deploymentKey of deployments) {
        outcomes.push(
          await loadContributorSnapshot(dbs.get(deploymentKey)!, configs.get(deploymentKey)!),
        );
      }
      const failed = outcomes.find(
        (outcome): outcome is Extract<ContributorSnapshotOutcome, { status: 'failed' }> =>
          outcome.status === 'failed',
      );
      if (failed) {
        marketOutcomes.push({ status: 'failed', marketKey, code: failed.code });
        continue;
      }
      if (outcomes.some((outcome) => outcome.status === 'no-publication')) {
        marketOutcomes.push({ status: 'no-publication', marketKey });
        continue;
      }
      const snapshots = outcomes.filter(
        (outcome): outcome is ContributorSnapshot => outcome.status === 'snapshot',
      );
      const manualRecords = input.includeManualOffers
        ? await loadManualOffers(input.rootDir ?? path.resolve('.'), baseConfig)
        : [];
      const manualSnapshot = manualOffersSnapshot(baseConfig, manualRecords, snapshots);
      marketOutcomes.push(
        composeMarketProjection(manualSnapshot ? [...snapshots, manualSnapshot] : snapshots, baseConfig),
      );
    }

    const byMarket = new Map<ReviewedMarketKey, MarketProjectionOutcome>(
      REVIEWED_MARKET_KEYS.map((marketKey, index) => [marketKey, marketOutcomes[index]!]),
    );
    const ordered = PUBLIC_SHEET_MARKET_ORDER.map((key) => {
      const outcome = byMarket.get(key);
      if (!outcome) throw new Error(`missing projection outcome for ${key}`);
      return outcome;
    });
    if (ordered.some((outcome) => outcome.status === 'failed')) {
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        markets: ordered,
      };
    }
    if (ordered.some((outcome) => outcome.status === 'no-publication')) {
      return {
        status: 'not-ready',
        selectedMarketKey,
        markets: ordered,
      };
    }
    const editions = ordered.flatMap((outcome) =>
      outcome.status === 'edition' ? [outcome.projection] : [],
    );
    if (editions.length !== 2) {
      return {
        status: 'failed',
        selectedMarketKey,
        code: 'MARKET_PROJECTION_FAILED',
        markets: ordered,
      };
    }
    return {
      status: 'ready',
      selectedMarketKey,
      markets: [editions[0]!, editions[1]!],
    };
  } finally {
    for (const db of dbs.values()) {
      await closeDb(db);
    }
  }
}

export function combinedProjectionFailureMessage(outcome: Extract<CombinedProjectionOutcome, { status: 'failed' }>): string {
  if (outcome.code === 'DATABASE_URL_REQUIRED') return 'DATABASE_URL is required for the combined public sheet';
  if (outcome.code === 'DATABASE_URL_INVALID') return 'DATABASE_URL is not a valid PostgreSQL URL';
  if (outcome.code === 'COUNTERPART_DATABASE_URL_REQUIRED') {
    return 'GPU_LEDGER_OTHER_DATABASE_URL is required for the combined public sheet';
  }
  if (outcome.code === 'COUNTERPART_DATABASE_URL_INVALID') {
    return 'GPU_LEDGER_OTHER_DATABASE_URL is not a valid counterpart database URL';
  }
  if (outcome.code === 'PRIMARY_DATABASE_URL_REQUIRED') {
    return 'GPU_LEDGER_PRIMARY_DATABASE_URL is required for the combined public sheet';
  }
  if (outcome.code === 'PRIMARY_DATABASE_URL_INVALID') {
    return 'GPU_LEDGER_PRIMARY_DATABASE_URL is not a valid PostgreSQL URL';
  }
  if (outcome.code === 'RU_SUPPLEMENT_DATABASE_URL_REQUIRED') {
    return 'GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL is required for the combined public sheet';
  }
  if (outcome.code === 'RU_SUPPLEMENT_DATABASE_URL_INVALID') {
    return 'GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL is not a valid PostgreSQL URL';
  }
  if (outcome.code === 'DEPLOYMENT_NOT_PUBLIC_CONTRIBUTOR') {
    return 'Selected deployment is not in the reviewed public contributor set';
  }
  if (outcome.code === 'ACTIVE_CONTRIBUTOR_CONFIG_INVALID') {
    return 'Active public contributor configuration is invalid';
  }
  const details = outcome.markets
    .filter((market): market is Extract<MarketProjectionOutcome, { status: 'failed' }> => market.status === 'failed')
    .map((market) => `${market.marketKey}: ${market.code}`);
  return `combined public sheet projection failed${details.length ? ` (${details.join(', ')})` : ''}`;
}
