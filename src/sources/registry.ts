import type { Adapter, DailyRequiredRequest } from '../domain/adapter.js';
import { DailyError } from '../domain/errors.js';
import { marketFor, type MarketKey } from '../markets.js';
import { derivedRequestContextId, type SourceDefinition } from './define.js';
import type { RegionRule } from './region.js';
import { source as beachaudio } from './beachaudio/source.js';
import { source as hssl } from './hssl/source.js';
import { source as staples } from './staples/source.js';
import { source as asusEshopUs } from './asus-eshop-us/source.js';
import { source as regard } from './regard/source.js';
import { source as citilink } from './citilink/source.js';
import { source as kns } from './kns/source.js';
import { source as pcnation } from './pcnation/source.js';
import { source as sabrepc } from './sabrepc/source.js';
import { source as aztekcomputers } from './aztekcomputers/source.js';
import { source as jarhearts } from './jarhearts/source.js';
import { source as wantechnologies } from './wantechnologies/source.js';
import { source as valenceconnected } from './valenceconnected/source.js';
import { source as sinya } from './sinya/source.js';
import { source as pckoubou } from './pckoubou/source.js';
import { source as dospara } from './dospara/source.js';
import { source as compuzone } from './compuzone/source.js';

/** The only list of sources. Order = sources.lock.json line order (tested). */
export const SOURCES: readonly SourceDefinition[] = Object.freeze([
  regard,
  citilink,
  beachaudio,
  hssl,
  staples,
  asusEshopUs,
  kns,
  pcnation,
  sabrepc,
  aztekcomputers,
  jarhearts,
  wantechnologies,
  valenceconnected,
  sinya,
  pckoubou,
  dospara,
  compuzone,
]);

/** Printed column order of the RF-only sheet and of the archival notice of 2026-12-20: the two
 * ru-moscow sources admitted by then. Closed: a later source never joins. Live sheet order is SOURCES order. */
export const RF_SHEET_COLUMNS: readonly SourceDefinition[] = Object.freeze([citilink, regard]);

const BY_KEY = new Map<string, SourceDefinition>();
for (const source of SOURCES) {
  if (BY_KEY.has(source.key)) {
    throw new Error(`SOURCE_REGISTRY: duplicate source key ${source.key}`);
  }
  BY_KEY.set(source.key, source);
}

export function sourceDefinition(key: string): SourceDefinition {
  const found = findSource(key);
  if (found === undefined) {
    throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${key}`);
  }
  return found;
}

export const findSource = (key: string): SourceDefinition | undefined => BY_KEY.get(key);

export const sourceKeysFor = (market: MarketKey): readonly string[] =>
  SOURCES.filter((source) => source.market === market).map((source) => source.key);

/** The one reviewed request of a one-product source in this market, otherwise null. */
export function reviewedRequestFor(key: string, market: MarketKey): DailyRequiredRequest | null {
  const source = findSource(key);
  return source?.market === market ? (source.reviewedRequest ?? null) : null;
}

export const originFor = (key: string): string => new URL(sourceDefinition(key).homepage).origin;

export const sellerKeyFor = (key: string): string => sourceDefinition(key).key;

export const adapterBuildFor = (key: string): string =>
  `${key}@${sourceDefinition(key).adapter.version}`;

export function requestContextFor(key: string): {
  id: string;
  sourceKey: string;
  headers: Record<string, string>;
} {
  const d = sourceDefinition(key);
  return {
    id: d.legacyRequestContextId ?? derivedRequestContextId(d),
    sourceKey: d.key,
    headers: { ...marketFor(d.market).requestHeaders, ...d.requestHeaders },
  };
}

/** Insertion order = keys order, so map order matches today's literals even where a digest would see it. */
export function deriveMap<K extends string, V>(keys: readonly K[], f: (key: K) => V): Record<K, V> {
  return Object.fromEntries(keys.map((k) => [k, f(k)])) as Record<K, V>;
}

/** Same contract as today's rf/us/knsCreateAdapter: a fresh instance for a member's build, otherwise null. */
export function adapterFactory(keys: readonly string[]): (build: string) => Adapter | null {
  return (build) => {
    const key = keys.find((k) => adapterBuildFor(k) === build);
    if (key === undefined) return null;
    const { adapter } = sourceDefinition(key);
    return adapter.make(adapter.version);
  };
}

/** Throws CONFIG_DRIFT at load if a key's market != market or the keys' verifyRegion differ; returns the shared rule. */
export function deploymentRegionRule(market: MarketKey, keys: readonly string[]): RegionRule {
  if (keys.length === 0) {
    throw new Error(`CONFIG_DRIFT: deployment for ${market} has no sources`);
  }
  const rule = sourceDefinition(keys[0]!).verifyRegion;
  for (const key of keys) {
    const source = sourceDefinition(key);
    if (source.market !== market) {
      throw new Error(`CONFIG_DRIFT: source ${key} belongs to ${source.market}, not ${market}`);
    }
    if (source.verifyRegion !== rule) {
      throw new Error(`CONFIG_DRIFT: source ${key} has a different region rule`);
    }
  }
  return rule;
}
