import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import {
  assertNoRow,
  bcAttributes,
  decoderFor,
  loadUsFixture,
  mutateBcData,
  replaceOnce,
  usCapture,
  usRoute,
  usScope,
  US_SOURCE_KEYS,
  type UsSourceKey,
} from './helpers/us-fixtures.ts';

test('Beach Audio and HSSL form the one same-lane MSI board pair with distinct seller identities and text-safe IDs', async () => {
  const beachRoute = usRoute('beachaudio');
  const hsslRoute = usRoute('hssl');
  assert.equal(beachRoute.boardSlug, hsslRoute.boardSlug);
  assert.equal(beachRoute.configSlug, hsslRoute.configSlug);
  assert.equal(beachRoute.mpn, hsslRoute.mpn);
  assert.notEqual(beachRoute.sellerKey, hsslRoute.sellerKey);
  assert.notEqual(beachRoute.url, hsslRoute.url);
  assert.equal(beachRoute.productId, '21290716');
  assert.equal(hsslRoute.productId, 'HS-MSI-G506T-16V2CBP');
  assert.equal(typeof beachRoute.productId, 'string');
  assert.equal(typeof hsslRoute.productId, 'string');
  assert.equal(hsslRoute.key, 'product:HS-MSI-G506T-16V2CBP');
  const hsslPage = decoderFor('hssl').decode(
    usScope('hssl'),
    usCapture('hssl', await loadUsFixture('hssl')),
  );
  const hsslRow = hsslPage.rows[0]!;
  assert.equal(hsslRow.itemKey, 'HS-MSI-G506T-16V2CBP');
  assert.equal(hsslRow.listingKey, 'product:HS-MSI-G506T-16V2CBP');
  assert.equal(typeof hsslRow.itemKey, 'string');
  assert.equal(validatePublicProductUrl(hsslRow.url, 'hssl'), hsslRoute.url);
  // Beach Audio's numeric-looking SKU also stays a string through the candidate.
  const beachPage = decoderFor('beachaudio').decode(
    usScope('beachaudio'),
    usCapture('beachaudio', await loadUsFixture('beachaudio')),
  );
  assert.equal(typeof beachPage.rows[0]?.itemKey, 'string');
  assert.equal(beachPage.rows[0]?.itemKey, '21290716');

  // Breaking either UPC/MPN correspondence must not silently create the comparison.
  const hsslBase = await loadUsFixture('hssl');
  const badUpc = mutateBcData(hsslBase, (parsed) => {
    bcAttributes(parsed)['upc'] = '824142445045';
  });
  assertNoRow(decoderFor('hssl').decode(usScope('hssl'), usCapture('hssl', badUpc)), 'IDENTITY_EVIDENCE_CONFLICT');
  const badMpn = mutateBcData(hsslBase, (parsed) => {
    bcAttributes(parsed)['mpn'] = 'G506T-16V2CBQ';
  });
  assertNoRow(decoderFor('hssl').decode(usScope('hssl'), usCapture('hssl', badMpn)), 'MPN_MISMATCH');
  const beachBase = await loadUsFixture('beachaudio');
  const badBeachSpec = replaceOnce(
    beachBase,
    '<td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBP</td>',
    '<td class="spec_item_label">Manufacturer Part Number</td><td class="spec_item_value">G506T-16V2CBQ</td>',
  );
  assertNoRow(decoderFor('beachaudio').decode(usScope('beachaudio'), usCapture('beachaudio', badBeachSpec)), 'MPN_MISMATCH');
});

test('PNY and ASUS are different boards under one configuration, and Quill/Dual siblings get no credit', () => {
  const staples = usRoute('staples');
  const asus = usRoute('asus-eshop-us');
  assert.equal(staples.configSlug, asus.configSlug);
  assert.equal(staples.configSlug, 'rtx-5060-8gb-gddr7-desktop');
  assert.notEqual(staples.boardSlug, asus.boardSlug);
  assert.notEqual(staples.mpn, asus.mpn);
  assert.notEqual(staples.sellerKey, asus.sellerKey);
  assert.notEqual(staples.url, asus.url);
  assert.ok(staples.boardSlug.startsWith('pny-'));
  assert.ok(asus.boardSlug.startsWith('asus-prime-'));
  // ASUS Dual 5060 Ti 8 GB sibling is not a reviewed route or public link.
  assert.equal(validatePublicProductUrl(asus.url, 'asus-eshop-us'), asus.url);
  assert.equal(validatePublicProductUrl('https://eshop.asus.com/us/90yv0mp2-mvaa00-asus-dual-geforce-rtxtm-5060-ti-8gb-gddr7-oc-edition.html', 'asus-eshop-us'), null);
  // Quill is not an alias for Staples or a fifth reviewed source.
  assert.equal(validatePublicProductUrl('https://www.quill.com/pny-nvidia-geforce-rtx-5060-oc-dual-fan-pcie-50-8gb-gddr7-gaming-graphics-card-2280-mhz-core-black-vcg50608dfxpb1-o/cbs/55538823.html', 'staples'), null);
  assert.equal(usRoute('beachaudio').sellerKey, 'beachaudio');
});

test('US-online evidence is source-scoped and fails hard when page context is missing, not inferred from country/null region', async () => {
  const failures: Array<[UsSourceKey, string]> = [
    ['beachaudio', replaceOnce(await loadUsFixture('beachaudio'), '<meta property="og:site_name" content="Beach Audio" />', '<meta property="og:site_name" content="Unknown Shop" />')],
    ['hssl', replaceOnce(await loadUsFixture('hssl'), '<meta property="og:site_name" content="HSSL Technologies (NA)" />', '')],
    ['staples', replaceOnce(await loadUsFixture('staples'), '| Staples</title>', '</title>')],
    ['asus-eshop-us', replaceOnce(await loadUsFixture('asus-eshop-us'), '<meta property="og:site_name" content="ASUS eShop USA" />', '')],
  ];
  for (const [sourceKey, html] of failures) {
    // Even with US country and null scope region, missing page evidence fails closed.
    const page = decoderFor(sourceKey).decode(usScope(sourceKey), usCapture(sourceKey, html));
    assertNoRow(page, 'REGION_EVIDENCE_UNVERIFIED');
  }
  for (const sourceKey of US_SOURCE_KEYS) {
    const html = await loadUsFixture(sourceKey);
    const page = decoderFor(sourceKey).decode(usScope(sourceKey, { region: 'some-string' }), usCapture(sourceKey, html));
    assertNoRow(page, 'REGION_MISMATCH');
  }
});
