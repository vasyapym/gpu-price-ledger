import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createLiveAcquisition, fetchBounded } from '../src/domain/native-acquisition.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { StrictCitilinkDailyAdapter } from '../src/sources/citilink/daily-adapter.ts';
import { StrictRegardDailyAdapter } from '../src/sources/regard/daily-adapter.ts';
import type { Capture, SourceScope } from '../src/domain/adapter.ts';

const scope: SourceScope = {
  sourceKey: 'regard',
  country: 'RU',
  region: 'Москва',
  locale: 'ru-RU',
  channel: 'web',
  assortment: 'watchlist:test',
  boundaryVersion: 1,
  timezone: 'Europe/Moscow',
};

function captureFor(required: { key: string; url: string }, bytes: Uint8Array): Capture {
  return {
    requestKey: required.key,
    url: required.url,
    finalUrl: required.url,
    status: 200,
    bytes,
    fetchedAt: '2026-12-19T06:30:00.000Z',
    verifiedAt: '2026-12-19T06:30:00.000Z',
  };
}

test('native bounded fetch: streamed success, overflow cap, redirect refusal, content-length refusal, timeout cancellation', async () => {
  const hits = { target: 0, hangClosed: 0 };
  const server = createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset="utf-8"' });
      res.write('<html><body>hello ');
      res.end('bounded</body></html>');
      return;
    }
    if (req.url === '/overflow') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const timer = setInterval(() => res.write('0123456789'), 5);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/too-large-header') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '1000' });
      res.flushHeaders();
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/target' });
      res.end();
      return;
    }
    if (req.url === '/target') {
      hits.target += 1;
      res.end('<html><body>target</body></html>');
      return;
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><body>start');
      const timer = setInterval(() => res.write(' '), 20);
      req.on('close', () => {
        clearInterval(timer);
        hits.hangClosed += 1;
      });
      return;
    }
    if (req.url === '/denied') {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.write('starting denied body');
      req.on('close', () => {});
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const ok = await fetchBounded(`${base}/ok`, { method: 'GET' }, { timeoutMs: 1000, maxBytes: 1024 });
    assert.equal(ok.kind, 'response');
    if (ok.kind === 'response') {
      assert.equal(ok.status, 200);
      assert.equal(Buffer.from(ok.bytes).toString('utf8'), '<html><body>hello bounded</body></html>');
    }

    const overflow = await fetchBounded(`${base}/overflow`, { method: 'GET' }, { timeoutMs: 1000, maxBytes: 20 });
    assert.equal(overflow.kind, 'invalid_response');
    if (overflow.kind === 'invalid_response') assert.equal(overflow.code, 'TOO_LARGE');

    const headerTooLarge = await fetchBounded(
      `${base}/too-large-header`,
      { method: 'GET' },
      { timeoutMs: 1000, maxBytes: 20 },
    );
    assert.equal(headerTooLarge.kind, 'invalid_response');
    if (headerTooLarge.kind === 'invalid_response') assert.equal(headerTooLarge.code, 'TOO_LARGE');

    const redirect = await fetchBounded(`${base}/redirect`, { method: 'GET' }, { timeoutMs: 1000, maxBytes: 1024 });
    assert.equal(redirect.kind, 'invalid_response');
    if (redirect.kind === 'invalid_response') assert.equal(redirect.code, 'UNSAFE_REDIRECT');
    assert.equal(hits.target, 0);

    const denied = await fetchBounded(`${base}/denied`, { method: 'GET' }, { timeoutMs: 1000, maxBytes: 1024 });
    assert.equal(denied.kind, 'http_status');
    if (denied.kind === 'http_status') assert.equal(denied.status, 403);

    const timedOut = await fetchBounded(`${base}/hang`, { method: 'GET' }, { timeoutMs: 60, maxBytes: 1024 });
    assert.equal(timedOut.kind, 'transport_error');
    if (timedOut.kind === 'transport_error') assert.equal(timedOut.code, 'TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(hits.hangClosed >= 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('production live acquisition maps eight reviewed requests, exact headers and rejects unreviewed input', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }) as typeof fetch;
  const acquisition = createLiveAcquisition(config, fakeFetch);
  const controller = new AbortController();
  for (const sourceKey of ['regard', 'citilink'] as const) {
    const { boundary } = config.boundary(sourceKey);
    for (const request of boundary.expectedRequests) {
      const result = await acquisition.dispatch({
        request,
        contextId: request.requestContextId,
        ordinal: 1,
        timeoutMs: 20000,
        maxBytes: 4_194_304,
        signal: controller.signal,
      });
      assert.equal(result.kind, 'response');
    }
  }
  assert.equal(seen.length, 8);
  for (const [index, call] of seen.entries()) {
    const sourceKey = index < 4 ? 'regard' : 'citilink';
    const init = call.init;
    const headers = init.headers as Record<string, string>;
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(headers.Accept, 'text/html');
    assert.equal(headers['Accept-Encoding'], 'identity');
    assert.equal(headers.Authorization, undefined);
    if (sourceKey === 'citilink') assert.equal(headers.Cookie, '_space=msk_cl');
    else assert.equal(headers.Cookie, undefined);
    assert.ok(!call.url.includes('?'));
  }
  const boundary = config.boundary('regard').boundary;
  const forged = { ...boundary.expectedRequests[0]!, url: 'https://www.regard.ru/product/999999/forged' };
  await assert.rejects(() =>
    acquisition.dispatch({
      request: forged,
      contextId: forged.requestContextId,
      ordinal: 1,
      timeoutMs: 20000,
      maxBytes: 4_194_304,
      signal: controller.signal,
    }),
  );
  assert.equal(seen.length, 8);
});

test('strict daily adapters: Regard compact fixture without town state stays fail-closed; Citilink requires exact selected city', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const regardReq = config.boundary('regard').boundary.expectedRequests.find((r) => r.productId === '493607')!;
  const citilinkReq = config
    .boundary('citilink')
    .boundary.expectedRequests.find((r) => r.productId === '2100619')!;
  const regardBytes = await readFile(
    path.resolve('fixtures/sources/regard/pages/2026-12-19/product-493607.html'),
  );
  const regardPage = new StrictRegardDailyAdapter().decodeRequired(
    scope,
    captureFor(regardReq, regardBytes),
    regardReq,
  );
  assert.equal(regardPage.rows.length, 1);
  assert.equal(regardPage.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');
  assert.ok(regardPage.issues.some((issue) => issue.code === 'REGION_EVIDENCE_UNVERIFIED'));
  assert.equal(regardPage.rows[0]?.price, '119990.00');

  const citilinkBytes = await readFile(
    path.resolve('fixtures/sources/citilink/pages/2026-12-19/product-2100619.html'),
  );
  const citilinkPage = new StrictCitilinkDailyAdapter().decodeRequired(
    { ...scope, sourceKey: 'citilink' },
    captureFor(citilinkReq, citilinkBytes),
    citilinkReq,
  );
  assert.deepEqual(citilinkPage.issues, []);
  assert.equal(citilinkPage.rows.length, 1);
  assert.equal(citilinkPage.rows[0]?.price, '122820');
  assert.equal(citilinkPage.rows[0]?.currency, 'RUB');
  assert.equal(citilinkPage.rows[0]?.regionEvidence, 'Москва');
  assert.equal(citilinkPage.rows[0]?.attrs.cityId, 'msk_cl');

  const mutated = citilinkBytes
    .toString('utf8')
    .replace('"id": "msk_cl", "name": "Москва", "region": "Москва", "spaceId": "msk_cl"', '"id": "spb_cl", "name": "Санкт-Петербург", "region": "Санкт-Петербург", "spaceId": "spb_cl"');
  assert.notEqual(mutated, citilinkBytes.toString('utf8'));
  const wrongCity = new StrictCitilinkDailyAdapter().decodeRequired(
    { ...scope, sourceKey: 'citilink' },
    captureFor(citilinkReq, Buffer.from(mutated)),
    citilinkReq,
  );
  assert.ok(wrongCity.issues.some((issue) => issue.code === 'REGION_MISMATCH'));
});

test('Regard live price-region rule: Moscow town state verifies; missing or mismatched state stays quarantined', async () => {
  const config = await loadMarketConfig('ru-moscow');
  const regardReq = config.boundary('regard').boundary.expectedRequests.find((r) => r.productId === '493607')!;
  const base = (
    await readFile(path.resolve('fixtures/sources/regard/pages/2026-12-19/product-493607.html'))
  ).toString('utf8');
  const withState = (
    cookieTownId: number,
    townId: number,
    townName: string,
    scheduleCityId: number,
    extraHits: ReadonlyArray<{ id: number; name: string; country_id: number }> = [],
  ) =>
    Buffer.from(
      base.replace(
        '</head>',
        `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: {
            initialState: {
              town: {
                cookieTownId,
                townsHits: [...extraHits, { id: townId, name: townName, country_id: 1 }],
              },
              meta: { schedule: { cityId: scheduleCityId } },
            },
          },
        })}</script></head>`,
      ),
    );
  const decode = (bytes: Uint8Array) =>
    new StrictRegardDailyAdapter().decodeRequired(scope, captureFor(regardReq, bytes), regardReq);

  const verified = decode(withState(44, 44, 'Москва', 44));
  assert.deepEqual(verified.issues, []);
  assert.equal(verified.rows[0]?.attrs.regionStatus, 'verified');
  assert.equal(verified.rows[0]?.regionEvidence, 'Москва');

  const nearbyWithoutMoscow = decode(withState(44, 999, 'Ростов-на-Дону', 44));
  assert.deepEqual(nearbyWithoutMoscow.issues, []);
  assert.equal(nearbyWithoutMoscow.rows[0]?.attrs.regionStatus, 'verified');
  assert.equal(nearbyWithoutMoscow.rows[0]?.regionEvidence, 'Москва');

  for (const mismatched of [
    withState(137, 137, 'Санкт-Петербург', 137),
    withState(44, 44, 'Санкт-Петербург', 44),
    withState(44, 44, 'Москва', 137),
    withState(44, 44, 'Москва', 44, [{ id: 44, name: 'Москва', country_id: 1 }]),
  ]) {
    const page = decode(mismatched);
    assert.equal(page.rows[0]?.attrs.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');
    assert.ok(page.issues.some((issue) => issue.code === 'REGION_EVIDENCE_UNVERIFIED'));
  }
});
