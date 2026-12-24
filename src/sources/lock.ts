import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { catalogFixtureSchema, type CatalogFixture } from '../contracts.js';
import { drift, releasesOf, type SourceRelease } from './contract.js';
import { SOURCES } from './registry.js';

export const LOCK_FILE = fileURLToPath(new URL('./sources.lock.json', import.meta.url));

const CATALOG_FILES = ['watchlist-v1.json', 'watchlist-us-v1.json', 'watchlist-ru-r5.json'] as const;

export type SourceLock = Readonly<Record<string, string>>;

export function readCatalogs(): readonly CatalogFixture[] {
  return CATALOG_FILES.map((file) => {
    const path = fileURLToPath(new URL(`../../fixtures/catalog/${file}`, import.meta.url));
    return catalogFixtureSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) as CatalogFixture;
  });
}

export function formatLock(lock: SourceLock): string {
  return `${JSON.stringify(lock, null, 2)}\n`;
}

export function parseLock(text: string): SourceLock {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw drift('sources.lock.json is not valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw drift('sources.lock.json must be a flat object');
  }
  const lock: Record<string, string> = {};
  for (const [id, digest] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*@[1-9][0-9]*$/.test(id)) {
      throw drift(`sources.lock.json has a bad release id: ${id}`);
    }
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw drift(`sources.lock.json has a bad digest for ${id}`);
    }
    lock[id] = digest;
  }
  if (formatLock(lock) !== text) {
    throw drift('sources.lock.json is not canonical (duplicate keys, merge markers or hand formatting)');
  }
  return lock;
}

export function readLock(file = LOCK_FILE): SourceLock {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw drift(`cannot read sources lock file: ${file}`);
  }
  return parseLock(text);
}

export function extendLock(
  lock: SourceLock,
  releases: readonly SourceRelease[],
): { lock: SourceLock; appended: string[] } {
  const last = new Map<string, number>();
  for (const id of Object.keys(lock)) {
    const at = id.lastIndexOf('@');
    const key = id.slice(0, at);
    if (!releases.some((r) => r.key === key)) {
      throw drift(`${id} is locked but its source left the registry; keep it with status 'retired'`);
    }
    last.set(key, Math.max(last.get(key) ?? 0, Number(id.slice(at + 1))));
  }
  const next: Record<string, string> = { ...lock };
  const appended: string[] = [];
  for (const r of releases) {
    const id = `${r.key}@${r.release}`;
    const locked = last.get(r.key) ?? 0;
    if (r.release === locked) {
      if (lock[id] !== r.contractDigest) {
        throw drift(`${id} changed after it was locked; set release ${locked + 1}, then run npm run source:lock`);
      }
    } else if (r.release === locked + 1) {
      next[id] = r.contractDigest;
      appended.push(id);
    } else {
      throw drift(`${id} is out of order; the last locked release is ${locked}`);
    }
  }
  return { lock: next, appended };
}

export function assertSourceLock(file = LOCK_FILE): readonly SourceRelease[] {
  const releases = releasesOf(SOURCES, readCatalogs());
  const { appended } = extendLock(readLock(file), releases);
  if (appended.length > 0) throw drift(`${appended.join(', ')} not locked; run npm run source:lock`);
  return releases;
}

export function writeSourceLock(file = LOCK_FILE): string[] {
  const releases = releasesOf(SOURCES, readCatalogs());
  const { lock, appended } = extendLock(readLock(file), releases);
  if (appended.length > 0) writeFileSync(file, formatLock(lock), 'utf8');
  return appended;
}
