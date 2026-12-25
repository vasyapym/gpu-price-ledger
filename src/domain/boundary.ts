import type { CatalogFixture } from '../contracts.js';
import { digestValue } from './canonical-json.js';
import { normalizeMpn } from './identity.js';
import {
  normalizeCatalog,
  type NormalizedSourceConfig,
  type ReviewedBoundary,
  type ReviewedRequiredRequest,
  type SafetyPolicy,
} from './reviewed-config.js';
import type { SourceScope } from './adapter.js';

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
