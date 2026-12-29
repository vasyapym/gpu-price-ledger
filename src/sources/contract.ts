import type { CatalogFixture } from '../contracts.js';
import { digestValue, canonicalJson } from '../domain/canonical-json.js';
import { DailyError } from '../domain/errors.js';
import { normalizeMpn } from '../domain/identity.js';
import { marketFor, type Market } from '../markets.js';
import { derivedRequestContextId, type SourceDefinition } from './define.js';
import { regionRuleName } from './region.js';

export const drift = (message: string): DailyError => new DailyError('CONFIG_DRIFT', message);

export interface ContractBoard {
  slug: string;
  brand: string;
  variant: string;
  revision: string;
  config: { slug: string; vramMiB: number; memoryType: string; form: string };
  family: { slug: string; vendor: string; model: string };
}

export interface SourceRelease {
  key: string;
  release: number;
  contract: ReturnType<typeof sourceContract>;
  contractDigest: string;
}

export function boardIndex(catalogs: readonly CatalogFixture[]): ReadonlyMap<string, ContractBoard> {
  const families = new Map<string, CatalogFixture['families'][number]>();
  const configs = new Map<string, CatalogFixture['configs'][number]>();
  const boards = new Map<string, CatalogFixture['boards'][number]>();
  const byMpn = new Map<string, ContractBoard>();
  for (const catalog of catalogs) {
    for (const family of catalog.families) {
      const seen = families.get(family.slug);
      if (seen && canonicalJson(seen) !== canonicalJson(family)) {
        throw drift(`catalog family ${family.slug} differs between catalog files`);
      }
      families.set(family.slug, family);
    }
    for (const config of catalog.configs) {
      const seen = configs.get(config.slug);
      if (seen && canonicalJson(seen) !== canonicalJson(config)) {
        throw drift(`catalog config ${config.slug} differs between catalog files`);
      }
      configs.set(config.slug, config);
    }
    for (const board of catalog.boards) {
      const seen = boards.get(board.slug);
      if (seen && canonicalJson(seen) !== canonicalJson(board)) {
        throw drift(`catalog board ${board.slug} differs between catalog files`);
      }
      boards.set(board.slug, board);
    }
  }
  for (const board of boards.values()) {
    const config = configs.get(board.configSlug);
    if (config === undefined) {
      throw drift(`catalog board ${board.slug} has no config ${board.configSlug}`);
    }
    const family = families.get(config.familySlug);
    if (family === undefined) {
      throw drift(`catalog config ${config.slug} has no family ${config.familySlug}`);
    }
    const mpn = board.identifiers.find((id) => id.kind === 'mpn' && id.namespace === 'global');
    if (mpn === undefined) throw drift(`catalog board ${board.slug} has no global MPN`);
    const key = normalizeMpn(mpn.value);
    const existing = byMpn.get(key);
    if (existing !== undefined) {
      throw drift(`catalog MPN ${mpn.value} names two boards: ${existing.slug}, ${board.slug}`);
    }
    byMpn.set(key, {
      slug: board.slug,
      brand: board.brand,
      variant: board.variant,
      revision: board.revision,
      config: {
        slug: config.slug,
        vramMiB: config.vramMiB,
        memoryType: config.memoryType,
        form: config.form,
      },
      family: { slug: family.slug, vendor: family.vendor, model: family.model },
    });
  }
  return byMpn;
}

export function sourceContract(
  d: SourceDefinition,
  m: Market,
  boards: ReadonlyMap<string, ContractBoard>,
) {
  return {
    format: 1,
    key: d.key,
    release: d.release,
    market: {
      key: m.key,
      country: m.country,
      region: m.region,
      displayName: m.displayName,
      tz: m.tz,
      currency: m.currency,
      locale: m.locale,
      channel: m.channel,
    },
    storeName: d.storeName,
    homepage: d.homepage,
    trustClass: d.trustClass,
    assortment: d.assortment,
    policy: { policyVersion: d.policy.policyVersion, rights: d.policy.rights },
    requestContext: {
      id: d.legacyRequestContextId ?? derivedRequestContextId(d),
      headers: { ...m.requestHeaders, ...(d.requestHeaders ?? {}) },
    },
    ...(d.publicLink === undefined ? {} : { publicLink: d.publicLink }),
    adapterBuild: `${d.key}@${d.adapter.version}`,
    regionRule: regionRuleName(d.verifyRegion),
    items: d.items.map((item) => {
      const board = boards.get(normalizeMpn(item.mpn));
      if (board === undefined) throw drift(`${d.key} MPN ${item.mpn} has no catalog board`);
      const r = d.reviewedRequest;
      if (
        r !== undefined &&
        normalizeMpn(item.mpn) === normalizeMpn(r.mpn) &&
        (r.boardSlug !== board.slug || r.configSlug !== board.config.slug)
      ) {
        throw drift(`${d.key} reviewedRequest and the catalog name different boards`);
      }
      return { mpn: item.mpn, productId: item.productId, url: item.url, board };
    }),
  };
}

export function releasesOf(
  sources: readonly SourceDefinition[],
  catalogs: readonly CatalogFixture[],
): readonly SourceRelease[] {
  const boards = boardIndex(catalogs);
  return sources.map((d) => {
    const contract = sourceContract(d, marketFor(d.market), boards);
    return { key: d.key, release: d.release, contract, contractDigest: digestValue(contract) };
  });
}
