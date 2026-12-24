import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { watchlistSchema } from '../src/contracts.ts';
import { closeDb, createDb } from '../src/db.ts';
import { migrateFixtureDatabase } from '../src/domain/profile-guard.ts';
import { readDeploymentCatalog, reviewedDescriptorForMarket } from '../src/domain/reviewed-config.ts';
import type { Adapter } from '../src/domain/adapter.ts';
import { seedCatalog } from '../src/domain/catalog.ts';
import { getOffers } from '../src/domain/query.ts';
import { ingestSourceSnapshot } from '../src/domain/source-ingest.ts';
import { CitilinkAdapter, citilinkSeeds } from '../src/sources/citilink/adapter.ts';
import { RegardAdapter, regardSeeds } from '../src/sources/regard/adapter.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { loadCitilinkFixtureCaptures, citilinkDefinitionFromWatchlist } from '../scripts/lib/citilink-captures.ts';
import { loadRegardFixtureCaptures, regardDefinitionFromWatchlist } from '../scripts/lib/regard-captures.ts';

const scheduledFor = '2026-12-18T22:30:00.000Z';
const asOf = '2026-12-18T22:35:00.000Z';

test('Regard + Citilink common Moscow RF scope: config-level, exact-board, freshness, config-only lane', async () => {
  const localDb = await createFixtureDatabase();
  const db = createDb(localDb.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-watchlist-evidence-'));
  try {
    await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    const catalog = await readDeploymentCatalog(reviewedDescriptorForMarket('ru-moscow'));
    await seedCatalog(db, catalog as never);
    const watchlist = watchlistSchema.parse(
      JSON.parse(await readFile(path.resolve('fixtures/watchlist-v1.json'), 'utf8')),
    );
    const regard = watchlist.sources['regard'];
    const citilink = watchlist.sources['citilink'];
    assert.ok(regard && citilink);
    assert.equal(citilink.region, 'Москва');

    const regardResult = await ingestSourceSnapshot(db, {
      definition: regardDefinitionFromWatchlist(watchlist, regard),
      scheduledFor,
      adapter: new RegardAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: regardSeeds(regard.items),
      captures: await loadRegardFixtureCaptures(regard),
      evidenceDir,
    });
    const citilinkResult = await ingestSourceSnapshot(db, {
      definition: citilinkDefinitionFromWatchlist(watchlist, citilink),
      scheduledFor,
      adapter: new CitilinkAdapter(),
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: citilinkSeeds(citilink.items),
      captures: await loadCitilinkFixtureCaptures(citilink),
      evidenceDir,
    });
    assert.equal(regardResult.status, 'published');
    assert.equal(citilinkResult.status, 'published');
    assert.equal(regardResult.offersAccepted, 3);
    assert.equal(citilinkResult.offersAccepted, 3);

    const checks = [
      {
        slug: 'rtx-3060-12gb-gddr6-desktop',
        board: 'palit-rtx3060-infinity-2-oc-12gb',
        expected: [
          ['Regard', '5199000'],
          ['Citilink', '5216000'],
        ],
      },
      {
        slug: 'rtx-5060-ti-16gb-gddr7-desktop',
        board: 'asus-dual-rtx5060ti-o16g',
        expected: [
          ['Regard', '11999000'],
          ['Citilink', '12282000'],
        ],
      },
      {
        slug: 'rtx-5070-ti-16gb-gddr7-desktop',
        board: 'gigabyte-rtx5070ti-gaming-oc-16gb',
        expected: [
          ['Citilink', '21500000'],
          ['Regard', '21999000'],
        ],
      },
    ] as const;

    for (const check of checks) {
      const dto = await getOffers(db, {
        marketKey: 'ru-moscow',
        configSlug: check.slug,
        asOf,
      });
      assert.equal(dto.comparisonLevel, 'config');
      assert.equal(dto.market.region, 'Москва');
      assert.deepEqual(dto.warnings, []);
      assert.equal(dto.coverage.configuredSources, 2);
      assert.equal(dto.coverage.publishedSources, 2);
      assert.equal(dto.coverage.freshSources, 2);
      assert.equal(dto.coverage.eligibleSellers, 2);
      const offers = dto.groups.flatMap((group) => group.offers);
      assert.deepEqual(
        offers.map((offer) => [offer.seller.name, offer.price.minor]),
        check.expected.map(([seller, minor]) => [seller, minor]),
      );
      assert.ok(offers.every((offer) => offer.board?.slug === check.board));
      assert.ok(offers.every((offer) => offer.match === 'board'));
      assert.ok(offers.every((offer) => offer.market.region === 'Москва'));

      const exact = await getOffers(db, {
        marketKey: 'ru-moscow',
        configSlug: check.slug,
        boardSlug: check.board,
        asOf,
      });
      assert.equal(exact.comparisonLevel, 'board');
      const exactOffers = exact.groups.flatMap((group) => group.offers);
      assert.equal(exactOffers.length, 2);
      assert.ok(exactOffers.every((offer) => offer.board?.slug === check.board));
    }

    // Freshness boundary: fixtures verified 2026-12-18T22:30Z; 36h budget ends 2026-12-20T10:30Z.
    const freshBefore = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-20T10:29:00.000Z',
    });
    assert.equal(freshBefore.groups.flatMap((group) => group.offers).length, 2);
    const staleAfter = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-3060-12gb-gddr6-desktop',
      asOf: '2026-12-20T10:31:00.000Z',
    });
    assert.equal(staleAfter.groups.flatMap((group) => group.offers).length, 0);
    assert.equal(staleAfter.coverage.freshSources, 0);
    assert.ok(staleAfter.warnings.some((warning) => warning.includes('stale')));

    // Configuration-only match: board=null and never included in an exact-board comparison.
    const configOnlyAdapter: Adapter = {
      key: 'config-only-test',
      version: '0.1.0',
      decode() {
        return {
          rows: [
            {
              itemKey: 'cfg-only-1',
              listingKey: 'product:cfg-only-1',
              sellerKey: 'config-only-seller',
              sellerName: 'Config Only Seller',
              url: 'https://demo.example/config-only',
              title: 'NVIDIA GeForce RTX 5060 Ti 16GB GDDR7',
              mpn: null,
              attrs: {},
              condition: 'new',
              terms: 'regular',
              tax: 'unknown',
              stock: 'in_stock',
              price: '130000',
              currency: 'RUB',
              shipping: null,
              regionEvidence: 'Москва',
              locator: 'fake:row',
            },
          ],
          next: [],
          terminal: true,
          issues: [],
        };
      },
    };
    const configOnlyCaptureBytes = Buffer.from('{"fixture":"config-only"}');
    const configOnlyResult = await ingestSourceSnapshot(db, {
      definition: {
        market: watchlist.market,
        source: {
          key: 'config-only-test',
          storeName: 'Config Only Shop',
          homepage: 'https://demo.example/',
          enabled: true,
          policyVersion: 1,
          rights: 'owner policy test',
          trustClass: 'B',
        },
        scope: {
          locale: 'ru-RU',
          channel: 'web',
          assortment: 'watchlist:config-only-test',
          boundaryVersion: 1,
          region: 'Москва',
        },
      },
      scheduledFor,
      adapter: configOnlyAdapter,
      rulesVersion: '1',
      catalogVersion: '1',
      expectedRequests: [{ key: 'product:cfg-only-1', url: 'https://demo.example/config-only', purpose: 'product' }],
      captures: [
        {
          requestKey: 'product:cfg-only-1',
          url: 'https://demo.example/config-only',
          finalUrl: 'https://demo.example/config-only',
          status: 200,
          bytes: configOnlyCaptureBytes,
          fetchedAt: scheduledFor,
          verifiedAt: scheduledFor,
        },
      ],
      evidenceDir,
    });
    assert.equal(configOnlyResult.status, 'published');
    assert.equal(configOnlyResult.offersAccepted, 1);

    const configLevelAfter = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf,
    });
    const allOffers = configLevelAfter.groups.flatMap((group) => group.offers);
    assert.equal(allOffers.length, 3);
    const cfgOnly = allOffers.find((offer) => offer.seller.name === 'Config Only Seller');
    assert.ok(cfgOnly);
    assert.equal(cfgOnly.match, 'config');
    assert.equal(cfgOnly.board, null);
    assert.equal(cfgOnly.price.minor, '13000000');

    const exactAfter = await getOffers(db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      asOf,
    });
    const exactAfterOffers = exactAfter.groups.flatMap((group) => group.offers);
    assert.equal(exactAfterOffers.length, 2);
    assert.ok(exactAfterOffers.every((offer) => offer.seller.name !== 'Config Only Seller'));
  } finally {
    await closeDb(db);
    await localDb.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
