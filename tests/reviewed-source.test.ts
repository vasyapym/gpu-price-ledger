import test from 'node:test';
import assert from 'node:assert/strict';
import { readCatalogs, readLock, type SourceLock } from '../src/sources/lock.ts';
import { releasesOf } from '../src/sources/contract.ts';
import {
  reviewedSource,
  reviewedSourcesOf,
  sourcesFor,
  type NormalizedSourceConfig,
} from '../src/sources/reviewed.ts';
import { SOURCES, originFor } from '../src/sources/registry.ts';
import { verifyMarketRegion } from '../src/sources/region.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';
import { REVIEWED_REQUEST, REVIEWED_SCOPE } from '../src/sources/kns/request.ts';
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import { buildLiveRequestMap, createLiveAcquisition } from '../src/domain/native-acquisition.ts';
import { DailyError } from '../src/domain/errors.ts';
import { normalizeMpn } from '../src/domain/identity.ts';
import { MARKETS } from '../src/markets.ts';

const NORMALIZED_FIELDS: readonly (keyof NormalizedSourceConfig)[] = [
  'key',
  'sourceKey',
  'storeName',
  'homepage',
  'enabled',
  'policyVersion',
  'rights',
  'trustClass',
  'locale',
  'channel',
  'assortment',
  'boundaryVersion',
  'region',
  'requestContextId',
  'sellerKey',
  'items',
];

test('registry-backed sources group into markets in SOURCES order, all statuses', () => {
  assert.deepEqual(
    sourcesFor('ru-moscow').map((source) => source.key),
    ['regard', 'citilink', 'kns'],
  );
  assert.deepEqual(
    sourcesFor('us-online').map((source) => source.key),
    ['beachaudio', 'hssl', 'staples', 'asus-eshop-us'],
  );
  for (const marketKey of ['ru-moscow', 'us-online'] as const) {
    const expected = SOURCES.filter((source) => source.market === marketKey);
    const actual = sourcesFor(marketKey);
    assert.deepEqual(actual.map((source) => source.key), expected.map((source) => source.key));
    assert.deepEqual(actual.map((source) => source.status), expected.map((source) => source.status));
    assert.deepEqual(actual.map((source) => source.market.key), expected.map(() => marketKey));
  }
});

test('v2 sources match the registry and catalog structure for every market', () => {
  const catalog = readCatalogs()[0]!;
  const globalMpnBoards = new Map<string, string>();
  for (const board of catalog.boards) {
    for (const identifier of board.identifiers) {
      if (identifier.kind === 'mpn' && identifier.namespace === 'global') {
        globalMpnBoards.set(normalizeMpn(identifier.value), board.slug);
      }
    }
  }
  for (const market of MARKETS) {
    const definitions = SOURCES.filter((source) => source.market === market.key);
    const actual = sourcesFor(market.key);
    assert.deepEqual(actual.map((source) => source.key), definitions.map((source) => source.key));
    for (const [index, source] of actual.entries()) {
      const definition = definitions[index]!;
      assert.equal(source.key, definition.key);
      assert.equal(source.sourceKey, definition.key);
      assert.equal(source.sellerKey, definition.key);
      assert.equal(source.enabled, definition.status === 'active');
      assert.equal(source.boundaryVersion, source.release);
      assert.equal(source.adapterBuild, `${definition.key}@${definition.adapter.version}`);
      assert.equal(source.market.key, market.key);
      assert.equal(source.locale, market.locale);
      assert.equal(source.channel, market.channel);
      assert.equal(source.region, market.region);
      for (const field of NORMALIZED_FIELDS) {
        assert.notEqual(source[field], undefined, `${definition.key}.${field}`);
      }
      for (const item of source.items) {
        assert.equal(item.key, `product:${item.productId}`);
        assert.equal(item.origin, new URL(item.url).origin);
        assert.equal(item.boardSlug, globalMpnBoards.get(normalizeMpn(item.mpn)));
        const board = catalog.boards.find((row) => row.slug === item.boardSlug);
        assert.ok(board, `${definition.key} board ${item.boardSlug}`);
        assert.equal(item.configSlug, board.configSlug);
      }
    }
  }
});

test('contract digests equal the lock, boundary version equals release and listingRows is kns-only', () => {
  const lock = readLock();
  const releases = releasesOf(SOURCES, readCatalogs());
  for (const definition of SOURCES) {
    const source = reviewedSource(definition.key);
    const release = releases.find((item) => item.key === definition.key)!;
    assert.equal(source.contractDigest, lock[`${definition.key}@${definition.release}`]);
    assert.equal(source.contractDigest, release.contractDigest);
    assert.deepEqual(source.contract, release.contract);
    assert.equal(source.release, definition.release);
    assert.equal(source.boundaryVersion, source.release);
    assert.equal(source.adapterBuild, release.contract.adapterBuild);
  }
  assert.deepEqual(
    SOURCES.filter((definition) => reviewedSource(definition.key).listingRows).map((definition) => definition.key),
    ['kns'],
  );
});

test('reviewedSource throws UNKNOWN_SOURCE for an unregistered key', () => {
  assert.throws(
    () => reviewedSource('nope'),
    (error: unknown) => error instanceof DailyError && error.code === 'UNKNOWN_SOURCE',
  );
});

test('tampered or missing lock entries throw CONFIG_DRIFT before building sources', () => {
  const catalogs = readCatalogs();
  const lock = readLock();
  const tampered: SourceLock = { ...lock, [`regard@1`]: 'f'.repeat(64) };
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, tampered),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
  const missing: Record<string, string> = { ...lock };
  delete missing['regard@1'];
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, missing),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
  assert.throws(
    () => reviewedSourcesOf(SOURCES, catalogs, { ...lock, [`kns@2`]: 'a'.repeat(64) }),
    (error: unknown) => error instanceof DailyError && error.code === 'CONFIG_DRIFT',
  );
});

test('KNS origin ownership, public link, region validator and live request map are closed', async () => {
  assert.equal(originFor('kns'), 'https://www.kns.ru');
  assert.equal(validatePublicProductUrl(REVIEWED_REQUEST.url, 'kns'), REVIEWED_REQUEST.url);
  assert.equal(validatePublicProductUrl(`${REVIEWED_REQUEST.url}?x=1`, 'kns'), null);
  assert.equal(validatePublicProductUrl('https://www.kns.ru/product/other/', 'kns'), null);
  assert.equal(validatePublicProductUrl(REVIEWED_REQUEST.url, 'regard'), null);

  assert.deepEqual(verifyMarketRegion('ru-moscow', 'Москва', {}, 'Москва'), {
    ok: true,
    region: 'Москва',
  });
  assert.equal(verifyMarketRegion('ru-moscow', 'Москва', {}, 'Санкт-Петербург').ok, false);
  assert.deepEqual(
    verifyMarketRegion('ru-moscow', '', { regionStatus: 'REGION_EVIDENCE_UNVERIFIED' }, 'Москва'),
    { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' },
  );
  assert.deepEqual(
    verifyMarketRegion('ru-moscow', '', { regionStatus: 'REGION_MISMATCH' }, 'Москва'),
    { ok: false, code: 'REGION_MISMATCH' },
  );
  assert.deepEqual(verifyMarketRegion('ru-moscow', '', {}, 'Москва'), {
    ok: false,
    code: 'REGION_MISMATCH',
  });

  const config = await loadTestMarketConfig('ru-moscow', ['kns']);
  const requestMap = buildLiveRequestMap(config);
  assert.deepEqual([...requestMap.keys()], ['product:758716']);
  assert.equal(requestMap.get('product:758716')?.request.requestContextId, 'kns-ru-moscow-v1');
  assert.equal(requestMap.get('product:758716')?.request.sellerKey, 'kns');

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const acquisition = createLiveAcquisition(config, fakeFetch);
  const result = await acquisition.dispatch({
    request: REVIEWED_REQUEST,
    contextId: REVIEWED_REQUEST.requestContextId,
    ordinal: 1,
    timeoutMs: 20000,
    maxBytes: 4_194_304,
    signal: new AbortController().signal,
  });
  assert.equal(result.kind, 'response');
  assert.equal(seen[0]?.url, REVIEWED_REQUEST.url);
  assert.equal(seen[0]?.headers['Accept-Language'], 'ru-RU,ru;q=0.9');
  assert.equal(seen[0]?.headers.Cookie, undefined);
  const forged = { ...REVIEWED_REQUEST, url: `${REVIEWED_REQUEST.url}?x=1` };
  await assert.rejects(() =>
    acquisition.dispatch({
      request: forged,
      contextId: forged.requestContextId,
      ordinal: 1,
      timeoutMs: 20000,
      maxBytes: 4_194_304,
      signal: new AbortController().signal,
    }),
  );
  assert.deepEqual(REVIEWED_SCOPE, {
    sourceKey: 'kns',
    country: 'RU',
    region: 'Москва',
    locale: 'ru-RU',
    channel: 'web',
    assortment: 'watchlist:rtx-5060-ti-16gb',
    boundaryVersion: 1,
    timezone: 'Europe/Moscow',
  });
});
