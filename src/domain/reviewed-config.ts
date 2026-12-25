// Step 3f quarantine: deleted whole with GPU_LEDGER_DEPLOYMENT and supplement env vars.
import { DailyError } from './errors.js';
import { MARKETS, type MarketKey } from '../markets.js';
import { resolveMarketKey } from './market-config.js';
export const REVIEWED_DEPLOYMENT_KEYS = ['ru-moscow', 'us-online', 'ru-moscow-r5'] as const;
export type ReviewedDeploymentKey = (typeof REVIEWED_DEPLOYMENT_KEYS)[number];
export const ORIGINAL_DEPLOYMENT_BY_MARKET: Readonly<Record<MarketKey, ReviewedDeploymentKey>> = { 'ru-moscow': 'ru-moscow', 'us-online': 'us-online' };
export const ACTIVE_MARKET_CONTRIBUTORS: Readonly<Record<MarketKey, readonly ReviewedDeploymentKey[]>> = { 'ru-moscow': ['ru-moscow'], 'us-online': ['us-online'] };
export const PUBLIC_CONTRIBUTING_DEPLOYMENTS: readonly ReviewedDeploymentKey[] = MARKETS.flatMap((m) => ACTIVE_MARKET_CONTRIBUTORS[m.key]);
const DEPLOYMENT_MARKET: Readonly<Record<ReviewedDeploymentKey, MarketKey>> = { 'ru-moscow': 'ru-moscow', 'us-online': 'us-online', 'ru-moscow-r5': 'ru-moscow' };
export const isReviewedDeploymentKey = (v: string): v is ReviewedDeploymentKey => (REVIEWED_DEPLOYMENT_KEYS as readonly string[]).includes(v);
export const isPublicContributingDeployment = (k: ReviewedDeploymentKey): boolean => PUBLIC_CONTRIBUTING_DEPLOYMENTS.includes(k);
export const deploymentMarketKey = (k: ReviewedDeploymentKey): MarketKey => DEPLOYMENT_MARKET[k];
export interface ReviewedDeploymentSelection { marketKey: MarketKey; deploymentKey: ReviewedDeploymentKey }
export function assertV2Deployment(deploymentKey: ReviewedDeploymentKey): void { if (deploymentKey === 'ru-moscow-r5') throw new DailyError('V1_DEPLOYMENT', 'ru-moscow-r5 is retired in v2; use market ru-moscow'); }
export function resolveReviewedDeploymentSelector(input: { market?: string | null | undefined; deployment?: string | null | undefined }): ReviewedDeploymentSelection {
  const marketKey = resolveMarketKey(input.market);
  const raw = input.deployment?.trim();
  if (!raw) return { marketKey, deploymentKey: ORIGINAL_DEPLOYMENT_BY_MARKET[marketKey] };
  if (!isReviewedDeploymentKey(raw)) throw new Error(`CONFIG_DRIFT: unknown reviewed deployment selector: ${raw}`);
  if (DEPLOYMENT_MARKET[raw] !== marketKey) throw new Error(`CONFIG_DRIFT: reviewed deployment ${raw} does not belong to market ${marketKey}`);
  return { marketKey, deploymentKey: raw };
}
