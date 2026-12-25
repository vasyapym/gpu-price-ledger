import type { CatalogFixture } from '../contracts.js';
import type { RequestSpec, SourceScope } from './adapter.js';
import { digestValue } from './canonical-json.js';
import { normalizeMpn } from './identity.js';
import type { NormalizedSourceConfig } from '../sources/reviewed.js';

export type SafetyPolicy = {
  version: string;
  minSpacingMs: number;
  maxReservationsPerMoscowDate: number;
  maxDispatchesPerKey: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  scopeTimeoutMs: number;
  endMarginMs: number;
};

export type ReviewedPolicy = {
  version: number;
  rights: string;
  trustClass: 'A' | 'B' | 'C';
  safety: SafetyPolicy;
};

export type ReviewedRequiredRequest = RequestSpec & {
  productId: string;
  mpn: string;
  boardSlug: string;
  configSlug: string;
  sellerKey: string;
  requestContextId: string;
  origin: string;
};

export type ReviewedBoundary = {
  format: 2 | 3;
  /** Format 3 requires both release fields. */
  release?: number;
  contractDigest?: string;
  marketKey: string;
  scope: SourceScope;
  sourceHomepage: string;
  expectedRequests: ReviewedRequiredRequest[];
  contextDigest: string;
  comparisonDigest: string;
  policy: ReviewedPolicy;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  catalogDigest: string;
  acquisitionContractDigest?: string;
  interpretationContractDigest?: string;
};

export type DailyManifest = {
  format: 1 | 2;
  boundaryDigest: string;
  expectedRequests: ReviewedRequiredRequest[];
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  policy: ReviewedPolicy;
  contextDigest: string;
  timezone: string;
  opensAt: string;
  closesAt: string;
  retryOfRunId: string | null;
  acquisitionContractDigest?: string;
  interpretationContractDigest?: string;
};

export const REVIEWED_RULES_VERSION = '2';

/** Safety counters roll over on the Moscow civil date regardless of an enrollment's zone. */
export const REVIEWED_SAFETY_CALENDAR_TIMEZONE = 'Europe/Moscow';

/**
 * Concrete conservative safety settings pinned into every reviewed boundary.
 * The worker is one-shot and sequential; quotas are per exact origin per Moscow date.
 */
export const REVIEWED_SAFETY_POLICY: SafetyPolicy = {
  version: 'daily-safety-v2',
  minSpacingMs: 1200,
  maxReservationsPerMoscowDate: 6,
  maxDispatchesPerKey: 2,
  requestTimeoutMs: 20000,
  maxResponseBytes: 4_194_304,
  scopeTimeoutMs: 180000,
  endMarginMs: 15000,
};

export function validateSafetyPolicy(policy: SafetyPolicy): void {
  const ints = [
    policy.minSpacingMs,
    policy.maxReservationsPerMoscowDate,
    policy.maxDispatchesPerKey,
    policy.requestTimeoutMs,
    policy.maxResponseBytes,
    policy.scopeTimeoutMs,
    policy.endMarginMs,
  ];
  if (typeof policy.version !== 'string' || policy.version.trim().length === 0) {
    throw new Error('safety policy version is required');
  }
  if (!ints.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('safety policy values must be bounded non-negative integers');
  }
  if (
    policy.minSpacingMs <= 0 ||
    policy.maxReservationsPerMoscowDate <= 0 ||
    policy.maxDispatchesPerKey <= 0 ||
    policy.requestTimeoutMs <= 0 ||
    policy.maxResponseBytes <= 0 ||
    policy.scopeTimeoutMs <= 0 ||
    policy.endMarginMs < 0 ||
    policy.scopeTimeoutMs < policy.requestTimeoutMs ||
    policy.maxReservationsPerMoscowDate < policy.maxDispatchesPerKey
  ) {
    throw new Error('safety policy limits must be positive and internally consistent');
  }
}

export interface CatalogProjection {
  version: string;
  families: Array<{ slug: string; vendor: string; model: string }>;
  configs: Array<{
    slug: string;
    familySlug: string;
    vramMiB: number;
    memoryType: string;
    form: 'desktop' | 'mobile';
  }>;
  boards: Array<{
    slug: string;
    configSlug: string;
    brand: string;
    variant: string;
    revision: string;
    identifiers: Array<{ kind: 'mpn' | 'gtin' | 'sku'; namespace: string; value: string }>;
  }>;
}

export function normalizeCatalog(catalog: CatalogFixture): CatalogProjection {
  const families = [...catalog.families]
    .map((row) => ({ slug: row.slug, vendor: row.vendor, model: row.model }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const configs = [...catalog.configs]
    .map((row) => ({
      slug: row.slug,
      familySlug: row.familySlug,
      vramMiB: row.vramMiB,
      memoryType: row.memoryType,
      form: row.form,
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const boards = [...catalog.boards]
    .map((row) => ({
      slug: row.slug,
      configSlug: row.configSlug,
      brand: row.brand,
      variant: row.variant,
      revision: row.revision,
      identifiers: [...row.identifiers]
        .map((identifier) => ({
          kind: identifier.kind,
          namespace: identifier.namespace,
          value: identifier.kind === 'mpn' ? normalizeMpn(identifier.value) : identifier.value,
        }))
        .sort((a, b) => {
          const left = `${a.kind}:${a.namespace}:${a.value}`;
          const right = `${b.kind}:${b.namespace}:${b.value}`;
          return left < right ? -1 : left > right ? 1 : 0;
        }),
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { version: catalog.version, families, configs, boards };
}

export function buildManifest(
  boundary: ReviewedBoundary,
  boundaryDigest: string,
  slot: { opensAt: Date; closesAt: Date; timezone: string },
  retryOfRunId: string | null = null,
): DailyManifest {
  return {
    format: 2,
    boundaryDigest,
    expectedRequests: boundary.expectedRequests,
    adapterBuild: boundary.adapterBuild,
    rulesVersion: boundary.rulesVersion,
    catalogVersion: boundary.catalogVersion,
    policy: boundary.policy,
    contextDigest: boundary.contextDigest,
    timezone: slot.timezone,
    opensAt: slot.opensAt.toISOString(),
    closesAt: slot.closesAt.toISOString(),
    retryOfRunId,
    ...(boundary.acquisitionContractDigest
      ? { acquisitionContractDigest: boundary.acquisitionContractDigest }
      : {}),
    ...(boundary.interpretationContractDigest
      ? { interpretationContractDigest: boundary.interpretationContractDigest }
      : {}),
  };
}

export interface BoundaryMarket {
  key: string;
  country: string;
  region: string | null;
  displayName: string;
  tz: string;
}

export interface BuildSourceBoundaryInput {
  market: BoundaryMarket;
  source: NormalizedSourceConfig & { requestHeaders: Readonly<Record<string, string>> };
  safetyPolicy: SafetyPolicy;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  catalog: CatalogFixture;
  listingRows?: boolean;
  release?: { release: number; contractDigest: string };
}

export function buildSourceBoundary(input: BuildSourceBoundaryInput): {
  boundary: ReviewedBoundary;
  boundaryDigest: string;
} {
  const { market, source, safetyPolicy, adapterBuild, rulesVersion, catalogVersion, catalog } = input;
  const catalogDigest = digestValue(normalizeCatalog(catalog));
  const contextDigest = digestValue({
    id: source.requestContextId,
    sourceKey: source.sourceKey,
    headers: source.requestHeaders,
  });
  const comparisonDigest = digestValue({
    sourceKey: source.key,
    marketKey: market.key,
    region: source.region,
    locale: source.locale,
    channel: source.channel,
    assortment: source.assortment,
    sellerKey: source.sellerKey,
    requestContextId: source.requestContextId,
    contextDigest,
    products: source.items
      .map((item) => ({
        requestKey: item.key,
        productId: item.productId,
        mpn: normalizeMpn(item.mpn),
        boardSlug: item.boardSlug,
        configSlug: item.configSlug,
        url: item.url,
      }))
      .sort((a, b) => (a.requestKey < b.requestKey ? -1 : a.requestKey > b.requestKey ? 1 : 0)),
  });
  const sourceScope: SourceScope = {
    sourceKey: source.key,
    country: market.country,
    region: source.region,
    locale: source.locale,
    channel: source.channel,
    assortment: source.assortment,
    boundaryVersion: source.boundaryVersion,
    timezone: market.tz,
  };
  const expectedRequests: ReviewedRequiredRequest[] = source.items.map((item) => ({
    key: item.key,
    url: item.url,
    purpose: 'product',
    origin: item.origin,
    productId: item.productId,
    mpn: item.mpn,
    boardSlug: item.boardSlug,
    configSlug: item.configSlug,
    sellerKey: source.sellerKey,
    requestContextId: source.requestContextId,
  }));
  const acquisitionContractDigest = digestValue({
    market,
    scope: sourceScope,
    expectedRequests,
    contextDigest,
    physicalResponseContract: {
      status: 200,
      mediaType: 'text/html',
      charset: 'utf-8',
      maxBytes: safetyPolicy.maxResponseBytes,
    },
    acquisitionPolicyVersion: safetyPolicy.version,
  });
  const interpretationContractDigest = digestValue({
    adapterBuild,
    rulesVersion,
    catalogDigest,
    comparisonDigest,
    ...(input.listingRows === true ? { listingRows: true } : {}),
  });
  const shared = {
    marketKey: market.key,
    scope: sourceScope,
    sourceHomepage: source.homepage,
    expectedRequests,
    contextDigest,
    comparisonDigest,
    policy: {
      version: source.policyVersion,
      rights: source.rights,
      trustClass: source.trustClass,
      safety: safetyPolicy,
    },
    adapterBuild,
    rulesVersion,
    catalogVersion,
    catalogDigest,
    acquisitionContractDigest,
    interpretationContractDigest,
  };
  const boundary: ReviewedBoundary = input.release
    ? {
        format: 3,
        release: input.release.release,
        contractDigest: input.release.contractDigest,
        ...shared,
      }
    : { format: 2, ...shared };
  return { boundary, boundaryDigest: digestValue(boundary) };
}
