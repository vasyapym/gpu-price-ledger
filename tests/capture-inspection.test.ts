import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inspectCaptureBytes } from '../src/domain/live-operations.ts';
import { SOURCES } from '../src/sources/registry.ts';
import {
  sanitizeInspectionIssues,
  sanitizeInspectionRecord,
  type InspectionScalar,
} from '../src/sources/capture-inspect.ts';

const utf8 = (s: string) => new TextEncoder().encode(s);

const REGARD_VERIFIED_MOSCOW =
  '{"props":{"initialState":{"town":{"cookieTownId":44,"townsHits":[{"id":44,"name":"Москва","country_id":1}]},"meta":{"schedule":{"cityId":44}}}}}';

const CITILINK_VALID_NEXT_DATA = JSON.stringify({
  props: {
    initialState: {
      productPage: { productHeader: { payload: { productBase: { id: '2192810', price: { current: 49990 } } } } },
      layoutMain: { cityList: { payload: { city: { id: 'msk_cl', name: 'Москва' } } } },
    },
  },
});

test('regard inspection: verified Moscow product page reports JSON-LD and region diagnostics', () => {
  const html = `<!doctype html><html><head><title>RTX 3060</title>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","sku":795365,"name":"GPU"}]}</script>
<script id="__NEXT_DATA__" type="application/json">${REGARD_VERIFIED_MOSCOW}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'regard',
    requestKey: 'product:795365',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.equal(body.physicalClassification, 'OK');
  assert.deepEqual(body.authoritativePaths, { productJsonLd: true, productCount: 1 });
  assert.deepEqual(body.selectedDiagnostics, {
    productId: '795365',
    selectedCityId: '44',
    selectedCityName: 'Москва',
    regionStatus: 'verified',
  });
  assert.equal('productPriceCurrentPresent' in body.selectedDiagnostics, false);
  assert.deepEqual(body.issues, []);
});

test('regard inspection: broken JSON-LD, no Product and no region state fail closed', () => {
  const html = `<!doctype html><html><head><title>RTX 3060</title>
<script type="application/ld+json">{not json</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'regard',
    requestKey: 'product:795365',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { productJsonLd: false, productCount: 0 });
  assert.deepEqual(body.selectedDiagnostics, {
    productId: null,
    selectedCityId: null,
    selectedCityName: null,
    regionStatus: 'REGION_EVIDENCE_UNVERIFIED',
  });
  assert.deepEqual(body.issues, [
    { code: 'JSONLD_PARSE_ERROR', locator: 'script[application/ld+json]' },
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'jsonld:Product' },
  ]);
});

test('regard inspection: two Product nodes count twice and keep the first valid SKU', () => {
  const html = `<!doctype html><html><head>
<script type="application/ld+json">[{"@type":"Product","sku":"111"},{"@type":"Product","sku":"222"}]</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'regard',
    requestKey: 'product:111',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { productJsonLd: true, productCount: 2 });
  assert.equal(body.selectedDiagnostics.productId, '111');
  assert.equal(body.issues.some((i) => i.code === 'STRUCTURE_UNRECOGNIZED'), false);
});

test('citilink inspection: valid __NEXT_DATA__ reports verified Moscow region and price presence', () => {
  const html = `<!doctype html><html><head>
<script id="__NEXT_DATA__" type="application/json">${CITILINK_VALID_NEXT_DATA}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { nextData: true, productBase: true, city: true });
  assert.deepEqual(body.selectedDiagnostics, {
    productId: '2192810',
    selectedCityId: 'msk_cl',
    selectedCityName: 'Москва',
    productPriceCurrentPresent: true,
    regionStatus: 'verified',
  });
  assert.deepEqual(body.issues, []);
});

test('citilink inspection: non-Moscow city without current price is invalid and unflagged otherwise', () => {
  const next = JSON.stringify({
    props: {
      initialState: {
        productPage: { productHeader: { payload: { productBase: { id: '2192810', price: {} } } } },
        layoutMain: { cityList: { payload: { city: { id: 'spb_cl', name: 'Санкт-Петербург' } } } },
      },
    },
  });
  const html = `<!doctype html><html><head>
<script id="__NEXT_DATA__" type="application/json">${next}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.equal(body.selectedDiagnostics.productPriceCurrentPresent, false);
  assert.equal(body.selectedDiagnostics.selectedCityId, 'spb_cl');
  assert.equal(body.selectedDiagnostics.regionStatus, 'invalid');
  assert.deepEqual(body.issues, []);
});

test('citilink inspection: missing __NEXT_DATA__ reports all paths false', () => {
  const html = '<!doctype html><html><head><title>Citilink</title></head><body></body></html>';
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { nextData: false, productBase: false, city: false });
  assert.deepEqual(body.issues, [
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__' },
  ]);
});

test('citilink inspection: duplicate __NEXT_DATA__ emits both issues and inspects first script', () => {
  const html = `<!doctype html><html><head>
<script id="__NEXT_DATA__" type="application/json">${CITILINK_VALID_NEXT_DATA}</script>
<script id="__NEXT_DATA__" type="application/json">{"props":{}}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { nextData: false, productBase: true, city: true });
  assert.deepEqual(body.issues, [
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__ duplicate' },
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'script#__NEXT_DATA__' },
  ]);
});

test('citilink inspection: invalid JSON in __NEXT_DATA__ reports parse error with present script', () => {
  const html = `<!doctype html><html><head>
<script id="__NEXT_DATA__" type="application/json">{not json</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { nextData: true, productBase: false, city: false });
  assert.deepEqual(body.issues, [
    { code: 'NEXT_DATA_PARSE_ERROR', locator: 'script#__NEXT_DATA__' },
  ]);
});

test('citilink inspection: valid JSON missing productBase and city reports both structure issues', () => {
  const html = `<!doctype html><html><head>
<script id="__NEXT_DATA__" type="application/json">{"props":{"initialState":{}}}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'citilink',
    requestKey: 'product:2192810',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.deepEqual(body.authoritativePaths, { nextData: true, productBase: false, city: false });
  assert.deepEqual(body.issues, [
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'props.initialState.productPage.productHeader.payload.productBase' },
    { code: 'REGION_EVIDENCE_MISSING', locator: 'props.initialState.layoutMain.cityList.payload.city' },
  ]);
});

test('generic fallback: other registered sources report only the expected request productId', () => {
  const body = inspectCaptureBytes({
    sourceKey: 'beachaudio',
    requestKey: 'product:21290716',
    expectedRequest: { key: 'product:21290716', productId: '21290716' },
    bytes: utf8('<!doctype html><html><head><title>BeachAudio</title></head><body></body></html>'),
  });
  assert.deepEqual(body.authoritativePaths, {});
  assert.deepEqual(body.selectedDiagnostics, { productId: '21290716' });
  assert.deepEqual(body.issues, []);
});

test('generic fallback: unregistered source does not throw and reports productId null', () => {
  const body = inspectCaptureBytes({
    sourceKey: 'retired-store',
    requestKey: 'product:1',
    expectedRequest: null,
    bytes: utf8('<!doctype html><html><head><title>Retired</title></head><body></body></html>'),
  });
  assert.deepEqual(body.authoritativePaths, {});
  assert.deepEqual(body.selectedDiagnostics, { productId: null });
  assert.deepEqual(body.issues, []);
});


test('compuzone inspection decodes the reviewed EUC-KR page and reports OK', () => {
  const bytes = new Uint8Array(readFileSync(path.resolve('fixtures/sources/intl/pages/compuzone-1272554.html')));
  const body = inspectCaptureBytes({
    sourceKey: 'compuzone',
    requestKey: 'product:1272554',
    expectedRequest: { key: 'product:1272554', productId: '1272554' },
    bytes,
  });
  assert.equal(body.physicalClassification, 'OK');
  assert.ok(body.scriptCount > 0);
  assert.deepEqual(body.issues, []);
  assert.deepEqual(body.selectedDiagnostics, { productId: '1272554' });
});

test('registry: only regard and citilink define a source-owned inspector', () => {
  const keys = SOURCES.filter((source) => source.inspectCapture !== undefined).map((source) => source.key);
  assert.deepEqual(keys, ['regard', 'citilink']);
});

test('frame errors: unavailable, empty and invalid-UTF-8 bodies classify without scripts', () => {
  const cases: Array<{ bytes: Uint8Array | null; code: string }> = [
    { bytes: null, code: 'EVIDENCE_UNAVAILABLE' },
    { bytes: new Uint8Array(0), code: 'INVALID_BODY' },
    { bytes: new Uint8Array([0xff, 0xfe]), code: 'UNSUPPORTED_CHARSET' },
  ];
  for (const { bytes, code } of cases) {
    const body = inspectCaptureBytes({
      sourceKey: 'regard',
      requestKey: 'product:795365',
      expectedRequest: null,
      bytes,
    });
    assert.equal(body.physicalClassification, code);
    assert.equal(body.scriptCount, 0);
    assert.deepEqual(body.scriptTypes, []);
    assert.deepEqual(body.authoritativePaths, {});
    assert.deepEqual(body.selectedDiagnostics, {});
    assert.deepEqual(body.issues, [{ code, locator: 'document' }]);
  }
});

test('frame denial precedes source issues and script types normalize the mime essence', () => {
  const html = `<!doctype html><html><head><title>Verify you are human</title>
<script type="application/ld+json; charset=utf-8">{}</script>
</head><body></body></html>`;
  const body = inspectCaptureBytes({
    sourceKey: 'regard',
    requestKey: 'product:795365',
    expectedRequest: null,
    bytes: utf8(html),
  });
  assert.equal(body.physicalClassification, 'OK');
  assert.equal(body.scriptCount, 1);
  assert.deepEqual(body.scriptTypes, ['application/ld+json']);
  assert.deepEqual(body.issues, [
    { code: 'HOST_CHALLENGE', locator: 'document' },
    { code: 'STRUCTURE_UNRECOGNIZED', locator: 'jsonld:Product' },
  ]);
});

test('seam sanitization bounds values, rejects control chars and drops __proto__ keys', () => {
  const longKey = 'k'.repeat(65);
  const raw: Record<string, InspectionScalar> = {
    long: 'x'.repeat(129),
    ctrl: 'a\u0001b',
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    ok: 'yes',
    b: true,
    n: 5,
    nil: null,
    [longKey]: 'v',
    ['__proto__']: 'x',
  };
  const out = sanitizeInspectionRecord(raw);
  assert.deepEqual(out, { long: null, ctrl: null, nan: null, inf: null, ok: 'yes', b: true, n: 5, nil: null });
  assert.equal(Object.hasOwn(out, '__proto__'), false);
  assert.equal(Object.hasOwn(out, longKey), false);

  const issues = sanitizeInspectionIssues([
    { code: 'A'.repeat(65), locator: 'x'.repeat(129) },
    { code: 'BAD\u0001CODE', locator: 'loc\u001f' },
    { code: 'FINE', locator: 'loc' },
  ]);
  assert.deepEqual(issues, [
    { code: 'UNKNOWN_ISSUE', locator: 'document' },
    { code: 'UNKNOWN_ISSUE', locator: 'document' },
    { code: 'FINE', locator: 'loc' },
  ]);
});
