import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import type { INestApplication } from '@nestjs/common';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import type { Adapter, Candidate } from '../src/domain/adapter.ts';
import { listExpectedSlots, localDateAt, slotGeometry } from '../src/domain/daily-calendar.ts';
import {
  collectDailyCurrentDay,
  countSafetyDateReservations,
} from '../src/domain/daily-collect.ts';
import { enrollSources, provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { createSessionClock, type DailyContext } from '../src/domain/daily-clock.ts';
import {
  createInitialDatabaseProfileGuard,
  getLedgerIdentity,
} from '../src/domain/profile-guard.ts';
import {
  LIVE_READ_PROFILE,
  simulationReadProfile,
} from '../src/domain/operation-coverage.ts';
import { getCoverage, getOffers, getOffersWithProvenance } from '../src/domain/query.ts';
import { createReadContext } from '../src/domain/read-context.ts';
import { REVIEWED_SAFETY_POLICY, type SafetyPolicy } from '../src/domain/boundary.ts';
import { loadMarketConfig, marketIdentity } from '../src/domain/market-config.ts';
import { marketFor } from '../src/markets.ts';
import { sourcesFor } from '../src/sources/reviewed.ts';

function createReviewedAdapter(build: string): Adapter {
  const source = sourcesFor('us-online').find((s) => s.adapterBuild === build);
  if (!source) throw new Error(`CONFIG_DRIFT: unknown reviewed adapter build ${build}`);
  return source.adapter.make(source.adapter.version);
}
import { validatePublicProductUrl } from '../src/domain/public-link.ts';
import { LEDGER_TEST_KEYS, usRoute } from './helpers/us-fixtures.ts';
import { createLiveAcquisition } from '../src/domain/native-acquisition.ts';
import {
  ScriptedAcquisition,
  SimulationClock,
  responseBytes,
} from '../src/domain/daily-simulation.ts';
import type { WireResult } from '../src/domain/daily-acquisition.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import { createHttpApp } from '../src/http.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';
import { createSimulationScenario } from './helpers/scenario.ts';
import { createUsSimulationScenario, usFixtureBytes } from './helpers/us-scenario.ts';
import { loadTestMarketConfig } from './helpers/market-config.ts';

function mutateAdapter(base: Adapter, mutate: (row: Candidate) => Candidate): Adapter {
  const mapPage = (page: ReturnType<Adapter['decode']>) => ({
    ...page,
    rows: page.rows.map(mutate),
  });
  return {
    key: base.key,
    version: base.version,
    decode(scope, capture) {
      return mapPage(base.decode(scope, capture));
    },
    ...(base.decodeRequired
      ? {
          decodeRequired(scope, capture, required) {
            return mapPage(base.decodeRequired!(scope, capture, required));
          },
        }
      : {}),
  };
}

async function approvedSourceIds(
  scenario: Awaited<ReturnType<typeof createUsSimulationScenario>>,
  results: Awaited<ReturnType<typeof scenario.collect>>['results'],
): Promise<Record<string, { runId: string; interpretationId: string; publicationId: string }>> {
  const approved: Record<string, { runId: string; interpretationId: string; publicationId: string }> = {};
  for (const result of results) {
    const inspection = await scenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'review_required');
    assert.deepEqual(inspection.hardReasons, []);
    assert.ok(inspection.holdReasons.includes('BASELINE_REQUIRED'));
    assert.equal(inspection.canApprove, true);
    const review = await scenario.approve(result.interpretationId!);
    assert.equal(review.status, 'published');
    assert.ok(review.publicationId);
    approved[result.sourceKey] = {
      runId: result.runId!,
      interpretationId: review.interpretationId,
      publicationId: review.publicationId!,
    };
  }
  return approved;
}

test('disposable US ledger provisions, enrolls, acquires fixtures, holds first baselines, reviews, publishes and exposes exact USD offers', async () => {
  const scenario = await createUsSimulationScenario();
  try {
    assert.equal(scenario.config.marketKey, 'us-online');
    assert.equal(scenario.config.currency, 'USD');
    const identity = await getLedgerIdentity(scenario.db);
    assert.equal(identity.profile, 'simulation');
    assert.equal(identity.provisionDigest, scenario.config.provisionDigest);
    assert.equal(identity.provisionDigest, marketIdentity(marketFor('us-online'), REVIEWED_SAFETY_POLICY));

    const market = await scenario.db
      .selectFrom('market')
      .select(['key', 'country', 'region', 'display_name', 'tz'])
      .executeTakeFirstOrThrow();
    assert.deepEqual(market, {
      key: 'us-online',
      country: 'US',
      region: null,
      display_name: 'United States',
      tz: 'America/New_York',
    });
    const scopes = await scenario.db
      .selectFrom('scope')
      .innerJoin('source', 'source.id', 'scope.source_id')
      .select(['source.key as sourceKey', 'scope.locale', 'scope.channel', 'scope.assortment', 'scope.boundary_version'])
      .orderBy('source.key')
      .execute();
    assert.deepEqual(
      scopes.map((row) => [row.sourceKey, row.locale, row.channel, row.assortment, Number(row.boundary_version)]),
      [
        ['asus-eshop-us', 'en-US', 'web', 'watchlist:rtx-5060-8gb-gddr7-desktop', 1],
        ['beachaudio', 'en-US', 'web', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 1],
        ['hssl', 'en-US', 'web', 'watchlist:rtx-5060-ti-16gb-gddr7-desktop', 1],
        ['staples', 'en-US', 'web', 'watchlist:rtx-5060-8gb-gddr7-desktop', 1],
      ],
    );

    const enrolled = await scenario.enroll('2026-12-20');
    assert.equal(enrolled.items.length, 4);
    assert.ok(enrolled.items.every((item) => item.status === 'enrolled'));

    const collected = await scenario.collect();
    assert.equal(collected.results.length, 4);
    for (const result of collected.results) {
      assert.equal(result.status, 'review_required', `${result.sourceKey}: ${result.reasonCode}`);
      assert.equal(result.reasonCode, 'REVIEW_REQUIRED');
      assert.ok(result.interpretationId);
      assert.ok(result.runId);
    }
    const approved = await approvedSourceIds(scenario, collected.results);
    const sourceSellers = await scenario.db
      .selectFrom('source_seller')
      .innerJoin('source', 'source.id', 'source_seller.source_id')
      .select(['source.key as sourceKey', 'source_seller.external_key as externalKey'])
      .orderBy('source.key')
      .execute();
    assert.deepEqual(
      sourceSellers.map((row) => [row.sourceKey, row.externalKey]),
      [
        ['asus-eshop-us', 'asus-eshop-us'],
        ['beachaudio', 'beachaudio'],
        ['hssl', 'hssl'],
        ['staples', 'staples'],
      ],
    );

    scenario.setClock('2026-12-20T15:10:00.000Z');
    const asOf = '2026-12-20T15:10:00.000Z';

    const msi = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf,
    });
    assert.equal(msi.market.key, 'us-online');
    assert.equal(msi.market.country, 'US');
    assert.equal(msi.market.region, null);
    assert.equal(msi.comparisonLevel, 'config');
    assert.equal(msi.groups.length, 1);
    assert.equal(msi.groups[0]!.currency, 'USD');
    assert.equal(msi.groups[0]!.tax, 'excluded');
    assert.equal(msi.groups[0]!.condition, 'new');
    assert.equal(msi.groups[0]!.terms, 'regular');
    const msiOffers = msi.groups[0]!.offers;
    assert.deepEqual(
      msiOffers.map((offer) => [
        offer.seller.key,
        offer.seller.name,
        offer.store.key,
        offer.board?.slug,
        offer.price.minor,
        offer.price.currency,
        offer.price.tax,
        offer.stock,
        offer.url,
      ]),
      [
        [
          'beachaudio:beachaudio',
          'Beach Audio',
          'beachaudio',
          'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
          '96202',
          'USD',
          'excluded',
          'in_stock',
          usRoute('beachaudio').url,
        ],
        [
          'hssl:hssl',
          'HSSL Technologies',
          'hssl',
          'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
          '96788',
          'USD',
          'excluded',
          'in_stock',
          usRoute('hssl').url,
        ],
      ],
    );
    for (const offer of msiOffers) {
      assert.equal(validatePublicProductUrl(offer.url, offer.store.key), offer.url);
    }
    const msiBoard = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      asOf,
    });
    assert.equal(msiBoard.groups.flatMap((group) => group.offers).length, 2);
    const msiWrongBoard = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'pny-rtx-5060-8gb-oc-dual-fan',
      asOf,
    });
    assert.equal(msiWrongBoard.groups.flatMap((group) => group.offers).length, 0);

    const rtx5060 = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      asOf,
    });
    assert.equal(rtx5060.comparisonLevel, 'config');
    assert.equal(rtx5060.groups.length, 1);
    assert.equal(rtx5060.groups[0]!.currency, 'USD');
    assert.equal(rtx5060.groups[0]!.tax, 'unknown');
    const rtxOffers = rtx5060.groups[0]!.offers;
    assert.deepEqual(
      rtxOffers.map((offer) => [
        offer.seller.key,
        offer.seller.name,
        offer.board?.slug,
        offer.price.minor,
        offer.price.currency,
        offer.price.tax,
      ]),
      [
        ['staples:staples', 'Staples', 'pny-rtx-5060-8gb-oc-dual-fan', '46129', 'USD', 'unknown'],
        ['asus-eshop-us:asus-eshop-us', 'ASUS eShop USA', 'asus-prime-rtx-5060-8gb-oc', '53999', 'USD', 'unknown'],
      ],
    );
    for (const boardSlug of ['pny-rtx-5060-8gb-oc-dual-fan', 'asus-prime-rtx-5060-8gb-oc']) {
      const exact = await getOffers(scenario.db, {
        marketKey: 'us-online',
        configSlug: 'rtx-5060-8gb-gddr7-desktop',
        boardSlug,
        asOf,
      });
      const exactOffers = exact.groups.flatMap((group) => group.offers);
      assert.equal(exactOffers.length, 1);
      assert.equal(exactOffers[0]!.board?.slug, boardSlug);
    }

    const coverage = await getCoverage(scenario.db, 'us-online', asOf);
    assert.equal(coverage.configuredSources, 4);
    assert.equal(coverage.publishedSources, 4);
    assert.equal(coverage.freshSources, 4);
    assert.equal(coverage.eligibleSellers, 4);

    const provenance = await getOffersWithProvenance(scenario.db, 'us-online', asOf);
    assert.equal(provenance.length, 4);
    assert.ok(provenance.every((row) => row.currency === 'USD'));
    assert.ok(provenance.every((row) => row.marketKey === 'us-online'));
    assert.equal(
      provenance.find((row) => row.sourceKey === 'hssl')?.captureRequestKey,
      'product:HS-MSI-G506T-16V2CBP',
    );
    assert.equal(
      provenance.find((row) => row.sourceKey === 'hssl')?.captureUrl,
      usRoute('hssl').url,
    );
    assert.equal(
      provenance.find((row) => row.sourceKey === 'beachaudio')?.captureRequestKey,
      'product:21290716',
    );

    // HSSL complete text product ID survives request key, listing key, binding, stage key and capture key.
    const hssl = await scenario.db
      .selectFrom('observation as o')
      .innerJoin('listing as l', 'l.id', 'o.listing_id')
      .innerJoin('source as src', 'src.id', 'l.source_id')
      .innerJoin('stage as st', 'st.id', 'o.stage_id')
      .innerJoin('stage_evidence as se', 'se.stage_id', 'st.id')
      .innerJoin('capture as c', 'c.id', 'se.capture_id')
      .select([
        'l.item_key as itemKey',
        'l.listing_key as listingKey',
        'src.key as sourceKey',
        'o.url as url',
        'st.row_key as rowKey',
        'c.request_key as captureRequestKey',
        'c.redacted_url as captureUrl',
        'o.price_minor as priceMinor',
        'o.currency as currency',
      ])
      .where('src.key', '=', 'hssl')
      .executeTakeFirstOrThrow();
    assert.equal(hssl.itemKey, 'HS-MSI-G506T-16V2CBP');
    assert.equal(hssl.listingKey, 'product:HS-MSI-G506T-16V2CBP');
    assert.equal(hssl.captureRequestKey, 'product:HS-MSI-G506T-16V2CBP');
    assert.equal(hssl.captureUrl, usRoute('hssl').url);
    assert.equal(hssl.url, usRoute('hssl').url);
    assert.ok(hssl.rowKey.startsWith('product:HS-MSI-G506T-16V2CBP:product:HS-MSI-G506T-16V2CBP:'));
    assert.equal(String(hssl.priceMinor), '96788');
    assert.equal(hssl.currency, 'USD');
    const hsslBinding = await scenario.db
      .selectFrom('binding as b')
      .innerJoin('source as src', 'src.id', 'b.source_id')
      .select(['b.item_key as itemKey'])
      .where('src.key', '=', 'hssl')
      .executeTakeFirstOrThrow();
    assert.equal(hsslBinding.itemKey, 'HS-MSI-G506T-16V2CBP');
    const beach = await scenario.db
      .selectFrom('listing as l')
      .innerJoin('source as src', 'src.id', 'l.source_id')
      .select(['l.item_key as itemKey', 'l.listing_key as listingKey'])
      .where('src.key', '=', 'beachaudio')
      .executeTakeFirstOrThrow();
    assert.equal(beach.itemKey, '21290716');
    assert.equal(typeof beach.itemKey, 'string');
    assert.equal(beach.listingKey, 'product:21290716');

    const report = await scenario.report(asOf);
    assert.equal(report.market.key, 'us-online');
    assert.equal(report.market.region, null);
    assert.equal(report.shopping.coverage.configuredSources, 4);
    assert.equal(report.shopping.coverage.publishedSources, 4);
    assert.equal(report.shopping.coverage.freshSources, 4);
    assert.equal(report.shopping.coverage.eligibleSellers, 4);
    assert.deepEqual(
      report.shopping.sources.map((source) => [source.sourceKey, source.eligibleOffers, source.shoppingState]),
      [
        ['asus-eshop-us', 1, 'eligible'],
        ['beachaudio', 1, 'eligible'],
        ['hssl', 1, 'eligible'],
        ['staples', 1, 'eligible'],
      ],
    );

    // Replay/correction on the accepted Beach Audio publication: changed price publishes a replacement.
    const beachBase = createReviewedAdapter('beachaudio@1.0.0');
    const changedBeach = mutateAdapter(beachBase, (row) => ({
      ...row,
      price: '963.00',
    }));
    scenario.setClock('2026-12-20T15:15:00.000Z');
    const replayed = await scenario.replay(approved.beachaudio!.interpretationId, approved.beachaudio!.publicationId, {
      reviewAdapters: { beachaudio: changedBeach },
    });
    assert.equal(replayed.status, 'published');
    assert.ok(replayed.publicationId);
    assert.equal(replayed.supersededPublicationId, approved.beachaudio!.publicationId);
    scenario.setClock('2026-12-20T15:20:00.000Z');
    const corrected = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      asOf: '2026-12-20T15:20:00.000Z',
    });
    assert.deepEqual(
      corrected.groups.flatMap((group) => group.offers).map((offer) => [offer.seller.key, offer.price.minor]),
      [
        ['beachaudio:beachaudio', '96300'],
        ['hssl:hssl', '96788'],
      ],
    );
    const superseded = await scenario.db
      .selectFrom('publication')
      .select('superseded_at')
      .where('id', '=', approved.beachaudio!.publicationId)
      .executeTakeFirstOrThrow();
    assert.ok(superseded.superseded_at);
  } finally {
    await scenario.cleanup();
  }
});

const FAST_SAFETY: SafetyPolicy = {
  ...REVIEWED_SAFETY_POLICY,
  minSpacingMs: 10,
  requestTimeoutMs: 100,
  endMarginMs: 100,
};

test('single-product US source: out-of-stock exclusion, stock transition not identity failure, exact inclusive 30% drift hold', async () => {
  let hsslPrice = '967.80';
  let staplesStock: Candidate['stock'] = 'out';
  const wrappers: Record<string, Adapter> = {
    hssl: mutateAdapter(createReviewedAdapter('hssl@1.0.0'), (row) => ({ ...row, price: hsslPrice })),
    staples: mutateAdapter(createReviewedAdapter('staples@1.0.0'), (row) => ({ ...row, stock: staplesStock })),
  };
  const scenario = await createUsSimulationScenario({
    start: '2026-12-20T15:00:00.000Z',
    adapters: {
      hssl: wrappers.hssl!,
      staples: wrappers.staples!,
    },
  });
  try {
    await scenario.enroll('2026-12-20');
    const day1 = await scenario.collect();
    await approvedSourceIds(scenario, day1.results);
    scenario.setClock('2026-12-20T15:10:00.000Z');
    const day1Flow = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      asOf: '2026-12-20T15:10:00.000Z',
    });
    assert.deepEqual(
      day1Flow.groups.flatMap((group) => group.offers).map((offer) => [offer.seller.key, offer.stock]),
      [['asus-eshop-us:asus-eshop-us', 'in_stock']],
    );
    const day1Coverage = await scenario.report('2026-12-20T15:10:00.000Z');
    const staplesNow = day1Coverage.shopping.sources.find((source) => source.sourceKey === 'staples')!;
    assert.equal(staplesNow.freshOutOfStock, 1);
    assert.equal(staplesNow.eligibleOffers, 0);
    assert.equal(staplesNow.shoppingState, 'verified_unavailable');
    // Historical non-shopping out observation remains stored in the accepted snapshot.
    const outObservation = await scenario.db
      .selectFrom('observation as o')
      .innerJoin('listing as l', 'l.id', 'o.listing_id')
      .innerJoin('source as src', 'src.id', 'l.source_id')
      .select(['o.stock as stock', 'o.price_minor as priceMinor', 'o.currency as currency'])
      .where('src.key', '=', 'staples')
      .executeTakeFirstOrThrow();
    assert.equal(outObservation.stock, 'out');
    assert.equal(String(outObservation.priceMinor), '46129');
    assert.equal(outObservation.currency, 'USD');

    // Day two: HSSL rises exactly 30% (96780 -> 125814 minor); Staples returns in stock without a prior in-stock baseline.
    scenario.setClock('2026-12-21T15:00:00.000Z');
    hsslPrice = '1258.14';
    staplesStock = 'in_stock';
    const day2 = await scenario.collect();
    const hssl = day2.results.find((row) => row.sourceKey === 'hssl')!;
    assert.equal(hssl.status, 'review_required');
    const hsslInspection = await scenario.inspect(hssl.interpretationId!);
    assert.deepEqual(hsslInspection.hardReasons, []);
    assert.ok(hsslInspection.holdReasons.includes('PRICE_DRIFT_30'));
    assert.equal(hsslInspection.canApprove, true);
    const comparison = hsslInspection.comparisons.find(
      (entry) =>
        (entry as { boardSlug?: string }).boardSlug === 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
    ) as
      | {
          oldMinor: string;
          newMinor: string;
          thresholdPercent: number;
          triggered: boolean;
          reason: string | null;
        }
      | undefined;
    assert.ok(comparison);
    assert.equal(comparison.oldMinor, '96780');
    assert.equal(comparison.newMinor, '125814');
    assert.equal(comparison.thresholdPercent, 30);
    assert.equal(comparison.triggered, true);
    assert.equal(comparison.reason, 'PRICE_DRIFT_30');

    const staples = day2.results.find((row) => row.sourceKey === 'staples')!;
    assert.equal(staples.status, 'review_required');
    const staplesInspection = await scenario.inspect(staples.interpretationId!);
    assert.deepEqual(staplesInspection.hardReasons, []);
    assert.ok(staplesInspection.holdReasons.includes('NEW_COMPARABLE_BASELINE_REQUIRED'));
    assert.equal(staplesInspection.holdReasons.includes('PRICE_DRIFT_30'), false);
    assert.equal(staplesInspection.canApprove, true);
    for (const unchanged of ['beachaudio', 'asus-eshop-us']) {
      assert.equal(day2.results.find((row) => row.sourceKey === unchanged)?.status, 'published');
    }
  } finally {
    await scenario.cleanup();
  }
});

test('one US source failure is isolated while the other three keep success', async () => {
  const scenario = await createUsSimulationScenario();
  try {
    await scenario.enroll('2026-12-20');
    const collected = await scenario.collect(async (input) =>
      input.request.productId === 'HS-MSI-G506T-16V2CBP'
        ? { kind: 'transport_error', code: 'DNS', bytesRead: null, retryable: true }
        : responseBytes(input, await usFixtureBytes(input.request.productId)),
    );
    const hssl = collected.results.find((row) => row.sourceKey === 'hssl')!;
    assert.equal(hssl.status, 'failed');
    assert.equal(hssl.reasonCode, 'DNS');
    assert.equal(hssl.interpretationId, null);
    for (const other of collected.results.filter((row) => row.sourceKey !== 'hssl')) {
      assert.equal(other.status, 'review_required');
    }
    const approved = await approvedSourceIds(
      scenario,
      collected.results.filter((row) => row.sourceKey !== 'hssl'),
    );
    assert.deepEqual(Object.keys(approved).sort(), ['asus-eshop-us', 'beachaudio', 'staples']);
    scenario.setClock('2026-12-20T15:10:00.000Z');
    const msi = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-20T15:10:00.000Z',
    });
    assert.deepEqual(
      msi.groups.flatMap((group) => group.offers).map((offer) => offer.seller.key),
      ['beachaudio:beachaudio'],
    );
    const flow = await getOffers(scenario.db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-8gb-gddr7-desktop',
      asOf: '2026-12-20T15:10:00.000Z',
    });
    assert.deepEqual(
      flow.groups.flatMap((group) => group.offers).map((offer) => offer.seller.key),
      ['staples:staples', 'asus-eshop-us:asus-eshop-us'],
    );
    const report = await scenario.report('2026-12-20T15:10:00.000Z');
    assert.equal(report.shopping.coverage.configuredSources, 4);
    assert.equal(report.shopping.coverage.publishedSources, 3);
    assert.equal(report.shopping.coverage.freshSources, 3);
    assert.equal(report.shopping.sources.find((source) => source.sourceKey === 'hssl')?.shoppingState, 'no_publication');
  } finally {
    await scenario.cleanup();
  }
});

test('US interpretation rejects wrong currency, empty/wrong US region evidence, unknown item identity and seller substitution; RF rejects USD', async () => {
  const scenario = await createUsSimulationScenario();
  try {
    await scenario.enroll('2026-12-20');
    const adapters: Record<string, Adapter> = {
      beachaudio: mutateAdapter(createReviewedAdapter('beachaudio@1.0.0'), (row) => ({
        ...row,
        currency: 'RUB',
      })),
      hssl: mutateAdapter(createReviewedAdapter('hssl@1.0.0'), (row) => ({
        ...row,
        regionEvidence: 'Москва',
      })),
      staples: mutateAdapter(createReviewedAdapter('staples@1.0.0'), (row) => ({
        ...row,
        itemKey: '99999999',
        listingKey: 'product:99999999',
      })),
      'asus-eshop-us': mutateAdapter(createReviewedAdapter('asus-eshop-us@1.0.0'), (row) => ({
        ...row,
        sellerKey: 'other-seller',
        sellerName: 'Other Seller',
      })),
    };
    const collected = await scenario.collect(undefined, { adapters });
    const expected: Record<string, string> = {
      beachaudio: 'PRICE_INVALID',
      hssl: 'REGION_MISMATCH',
      staples: 'PRODUCT_MISMATCH',
      'asus-eshop-us': 'PRODUCT_MISMATCH',
    };
    for (const result of collected.results) {
      assert.equal(result.status, 'quarantined', result.sourceKey);
      assert.equal(result.reasonCode, 'HARD_GATE');
      assert.ok(result.interpretationId);
      const inspection = await scenario.inspect(result.interpretationId);
      assert.equal(inspection.state, 'quarantined');
      assert.ok(
        inspection.hardReasons.includes(expected[result.sourceKey]!),
        `${result.sourceKey}: ${inspection.hardReasons.join(',')}`,
      );
      assert.equal(inspection.canApprove, false);
    }
    const counts = await sql<{ observations: number; publications: number }>`
      select (select count(*)::int from observation) as observations,
             (select count(*)::int from publication) as publications
    `.execute(scenario.db);
    assert.deepEqual(counts.rows[0], { observations: 0, publications: 0 });

    // Empty US region evidence is unverified, not a silent null match.
    const emptyRegion = await createUsSimulationScenario();
    try {
      await emptyRegion.enroll('2026-12-20');
      const regionAdapters: Record<string, Adapter> = {
        hssl: mutateAdapter(createReviewedAdapter('hssl@1.0.0'), (row) => ({
          ...row,
          regionEvidence: '',
        })),
      };
      const regionCollected = await emptyRegion.collect(undefined, { adapters: regionAdapters });
      const hssl = regionCollected.results.find((row) => row.sourceKey === 'hssl')!;
      assert.equal(hssl.status, 'quarantined');
      const inspection = await emptyRegion.inspect(hssl.interpretationId!);
      assert.ok(inspection.hardReasons.includes('REGION_EVIDENCE_UNVERIFIED'));
    } finally {
      await emptyRegion.cleanup();
    }
  } finally {
    await scenario.cleanup();
  }

  // RF reviewed market still rejects a USD candidate row.
  const rf = await createSimulationScenario();
  try {
    await rf.enroll('2031-03-01');
    rf.setClock('2031-03-01T06:30:00.000Z');
    const regard = rf.ctx.simulationAdapters!.regard!;
    const usdRegard = mutateAdapter(regard, (row) => ({ ...row, currency: 'USD' }));
    const ctx: DailyContext = {
      ...rf.ctx,
      simulationAdapters: {
        ...rf.ctx.simulationAdapters,
        regard: usdRegard,
      },
    };
    const acquisition = new ScriptedAcquisition(async (input) => {
      const { fixturePageBytes } = await import('./helpers/scenario.ts');
      return responseBytes(input, await fixturePageBytes(input.request.productId));
    });
    const collected = await rf.runSim((session) => collectDailyCurrentDay(session, ctx, { acquisition }));
    const regardResult = collected.results.find((row) => row.sourceKey === 'regard')!;
    assert.equal(regardResult.status, 'quarantined');
    const inspection = await rf.inspect(regardResult.interpretationId!);
    assert.ok(inspection.hardReasons.includes('PRICE_INVALID'));
  } finally {
    await rf.cleanup();
  }
});

test('operational selector, live profile guard, bound HTTP reads and evidence preconditions fail closed before writes or traffic', async () => {
  // Invalid GPU_LEDGER_MARKET selector fails before DB access.
  const cli = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/daily.ts', 'validate'], {
      cwd: path.resolve('.'),
      env: {
        PATH: process.env.PATH ?? '',
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        GPU_LEDGER_MARKET: 'us',
        GPU_LEDGER_HOST_LOCK_PORT: '0',
      },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  assert.equal(cli.exitCode, 4, cli.stderr);
  const failure = JSON.parse(cli.stdout) as { status: string; code: string };
  assert.equal(failure.status, 'error');
  assert.equal(failure.code, 'CONFIG_DRIFT');

  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const tempEvidence = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-us-live-evidence-'));
  let app: INestApplication | null = null;
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const usConfig = await loadTestMarketConfig('us-online', LEDGER_TEST_KEYS);
    const rfConfig = await loadTestMarketConfig('ru-moscow', ['regard', 'citilink']);
    const clock = new SimulationClock('2026-12-20T15:00:00.000Z');
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(
          session,
          { profile: 'live', clock, config: usConfig },
          { actor: 'test', reason: 'live US provision' },
        ),
    );
    assert.equal(opened.busy, false);
    if (opened.busy) return;

    const usGuard = createInitialDatabaseProfileGuard(usConfig);
    await usGuard.assertOperationalDatabase(db);
    const descriptorGuard = createInitialDatabaseProfileGuard({ marketKey: 'us-online' });
    await descriptorGuard.assertOperationalDatabase(db);
    await assert.rejects(
      () => createInitialDatabaseProfileGuard().assertOperationalDatabase(db),
      /provision digest|reviewed sources|market/,
    );
    await assert.rejects(
      () => createInitialDatabaseProfileGuard(rfConfig).assertOperationalDatabase(db),
      /provision digest|reviewed sources|market/,
    );

    const readContext = createReadContext('2026-12-20T15:30:00.000Z', 'live');
    app = await createHttpApp(db, {
      readContextResolver: () => readContext,
      profileGuard: usGuard,
      ledgerProfile: LIVE_READ_PROFILE,
      config: usConfig,
    });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;
    const reportResponse = await fetch(`${url}/v1/operation/coverage`);
    assert.equal(reportResponse.status, 200);
    const report = (await reportResponse.json()) as { market: { key: string; region: string | null } };
    assert.equal(report.market.key, 'us-online');
    assert.equal(report.market.region, null);
    const coverageResponse = await fetch(`${url}/v1/coverage`);
    assert.equal(coverageResponse.status, 200);
    const coverage = (await coverageResponse.json()) as { configuredSources: number };
    assert.equal(coverage.configuredSources, 4);
    const marketsResponse = await fetch(`${url}/v1/markets`);
    assert.equal(marketsResponse.status, 200);
    const markets = (await marketsResponse.json()) as Array<{ key: string }>;
    assert.deepEqual(markets.map((row) => row.key), ['us-online']);
    const crossMarket = await fetch(`${url}/v1/operation/coverage?market=ru-moscow&from=2026-12-20&to=2026-12-21`);
    assert.equal(crossMarket.status, 404);
    assert.equal(((await crossMarket.json()) as { error: { code: string } }).error.code, 'MARKET_NOT_FOUND');
    await app.close();
    app = null;

    // Missing evidence binding fails before recovery writes or any injected dispatch.
    const acquisition = new ScriptedAcquisition(() => {
      throw new Error('unexpected dispatch');
    });
    const liveCtx: DailyContext = {
      profile: 'live',
      clock,
      config: usConfig,
      evidenceDir: tempEvidence,
    };
    await assert.rejects(
      () =>
        runWithWriterSession(
          target.url,
          { requireSchema: true, verifyClock: false },
          (session) => collectDailyCurrentDay(session, liveCtx, { acquisition }),
        ),
      /EVIDENCE_ROOT_MISMATCH|evidence_init/,
    );
    assert.equal(acquisition.calls.length, 0);
    const counts = await sql<{ runs: number; dispatches: number }>`
      select (select count(*)::int from run) as runs,
             (select count(*)::int from dispatch_event) as dispatches
    `.execute(db);
    assert.deepEqual(counts.rows[0], { runs: 0, dispatches: 0 });
  } finally {
    if (app) await app.close();
    await closeDb(db);
    await target.stop();
    await rm(tempEvidence, { recursive: true, force: true });
  }
});

test('US calendar uses America/New_York civil geometry across DST; quota rolls at Moscow midnight inside one US date', async () => {
  const calendar = await createUsSimulationScenario({ start: '2027-03-13T15:00:00.000Z' });
  try {
    const spring = await calendar.enroll('2027-03-13', '2027-03-16');
    const fall = await calendar.enroll('2027-11-06', '2027-11-09');
    const hsslSpring = spring.items.find((item) => item.sourceKey === 'hssl')!;
    const hsslFall = fall.items.find((item) => item.sourceKey === 'hssl')!;
    const springSlots = await listExpectedSlots(calendar.db, {
      from: '2027-03-13',
      to: '2027-03-16',
      asOf: new Date('2027-03-15T12:00:00.000Z'),
      sourceKey: 'hssl',
      marketKey: 'us-online',
    });
    assert.deepEqual(
      springSlots.map((slot) => [
        slot.localDate,
        slot.slotKey.toISOString(),
        slot.opensAt.toISOString(),
        slot.closesAt.toISOString(),
        slot.timezone,
      ]),
      [
        [
          '2027-03-13',
          '2027-03-13T05:00:00.000Z',
          '2027-03-13T14:00:00.000Z',
          '2027-03-14T05:00:00.000Z',
          'America/New_York',
        ],
        [
          '2027-03-14',
          '2027-03-14T05:00:00.000Z',
          '2027-03-14T13:00:00.000Z',
          '2027-03-15T04:00:00.000Z',
          'America/New_York',
        ],
        [
          '2027-03-15',
          '2027-03-15T04:00:00.000Z',
          '2027-03-15T13:00:00.000Z',
          '2027-03-16T04:00:00.000Z',
          'America/New_York',
        ],
      ],
    );
    const springGeometry = await slotGeometry(calendar.db, hsslSpring.enrollmentId, '2027-03-14');
    assert.equal(springGeometry.opensAt.toISOString(), '2027-03-14T13:00:00.000Z');
    assert.equal(springGeometry.closesAt.toISOString(), '2027-03-15T04:00:00.000Z');
    const fallSlots = await listExpectedSlots(calendar.db, {
      from: '2027-11-06',
      to: '2027-11-09',
      asOf: new Date('2027-11-08T12:00:00.000Z'),
      sourceKey: 'hssl',
      marketKey: 'us-online',
    });
    assert.deepEqual(
      fallSlots.map((slot) => [
        slot.localDate,
        slot.slotKey.toISOString(),
        slot.opensAt.toISOString(),
        slot.closesAt.toISOString(),
      ]),
      [
        ['2027-11-06', '2027-11-06T04:00:00.000Z', '2027-11-06T13:00:00.000Z', '2027-11-07T04:00:00.000Z'],
        ['2027-11-07', '2027-11-07T04:00:00.000Z', '2027-11-07T14:00:00.000Z', '2027-11-08T05:00:00.000Z'],
        ['2027-11-08', '2027-11-08T05:00:00.000Z', '2027-11-08T14:00:00.000Z', '2027-11-09T05:00:00.000Z'],
      ],
    );
    const fallGeometry = await slotGeometry(calendar.db, hsslFall.enrollmentId, '2027-11-07');
    assert.equal(fallGeometry.opensAt.toISOString(), '2027-11-07T14:00:00.000Z');
    assert.equal(fallGeometry.closesAt.toISOString(), '2027-11-08T05:00:00.000Z');
  } finally {
    await calendar.cleanup();
  }

  const quota = await createUsSimulationScenario({
    start: '2026-12-20T20:50:00.000Z',
    safetyPolicy: {
      ...FAST_SAFETY,
      maxReservationsPerMoscowDate: 1,
      maxDispatchesPerKey: 1,
    },
  });
  try {
    const enrolled = await quota.runSim((session) =>
      enrollSources(session, quota.ctx, {
        start: '2026-12-20',
        endBefore: null,
        sourceKey: 'hssl',
        actor: 'test',
        reason: 'single-source quota rollover',
      }),
    );
    assert.equal(enrolled.items.length, 1);
    const first = await quota.collect((input) =>
      input.request.productId === 'HS-MSI-G506T-16V2CBP'
        ? { kind: 'transport_error', code: 'DNS', bytesRead: null, retryable: true }
        : responseBytes(input, Buffer.alloc(0)),
    );
    assert.equal(first.results.length, 1);
    const failed = first.results[0]!;
    assert.equal(failed.sourceKey, 'hssl');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reasonCode, 'DNS');
    assert.ok(failed.runId);
    const origin = 'https://hssl.us';
    assert.equal(await countSafetyDateReservations(quota.db, origin, new Date('2026-12-20T20:50:00.000Z')), 1);
    assert.equal(await localDateAt(quota.db, 'America/New_York', new Date('2026-12-20T20:50:00.000Z')), '2026-12-20');
    assert.equal(await localDateAt(quota.db, 'America/New_York', new Date('2026-12-20T21:10:00.000Z')), '2026-12-20');
    assert.equal(await countSafetyDateReservations(quota.db, origin, new Date('2026-12-20T21:10:00.000Z')), 0);

    quota.setClock('2026-12-20T21:10:00.000Z');
    // Moscow rollover alone does not create another ordinary run on the same Eastern date.
    const duplicateDay = await quota.collect();
    assert.equal(duplicateDay.results.length, 1);
    assert.equal(duplicateDay.results[0]!.status, 'skipped');
    assert.equal(duplicateDay.results[0]!.reasonCode, 'ALREADY_ATTEMPTED');
    const runsBeforeRetry = await sql<{ runs: number }>`select count(*)::int as runs from run`.execute(quota.db);
    assert.equal(Number(runsBeforeRetry.rows[0]?.runs), 1);
    const retried = await quota.retry(failed.runId!);
    assert.equal(retried.status, 'review_required');
    assert.equal(retried.reasonCode, 'REVIEW_REQUIRED');
    assert.equal(retried.attempt, 2);
    assert.ok(retried.runId && retried.runId !== failed.runId);
    const reservations = await sql<{ event_at: Date }>`
      select event_at from dispatch_event
      where origin = ${origin} and phase = 'reserved'
      order by id
    `.execute(quota.db);
    assert.equal(reservations.rows.length, 2);
    assert.ok(new Date(reservations.rows[0]!.event_at).toISOString() < '2026-12-20T21:00:00.000Z');
    assert.ok(new Date(reservations.rows[1]!.event_at).toISOString() >= '2026-12-20T21:10:00.000Z');
  } finally {
    await quota.cleanup();
  }
});


test('US shopping/coverage read paths exclude observations in a non-reviewed currency', async () => {
  const { migrateFixtureDatabase } = await import('../src/domain/profile-guard.ts');
  const { seedCatalog } = await import('../src/domain/catalog.ts');
  const { ingestSyntheticFeed } = await import('../src/domain/ingest.ts');
  const { readFile } = await import('node:fs/promises');
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-us-synthetic-'));
  try {
    await migrateFixtureDatabase(db, path.resolve('db/migrations'));
    const catalogRaw = (await loadMarketConfig('us-online')).catalog;
    await seedCatalog(db, catalogRaw);
    const rawFeed = {
      synthetic: true,
      capturedAt: '2026-12-20T15:00:00.000Z',
      verifiedAt: '2026-12-20T15:00:00.000Z',
      scheduledFor: '2026-12-20T15:00:00.000Z',
      adapterBuild: 'synthetic-us@1.0.0',
      rulesVersion: 'us-1',
      catalogVersion: 'us-1',
      source: {
        key: 'demo-us',
        storeName: 'Demo US Store',
        homepage: 'https://demo-us.example',
        enabled: true,
        policyVersion: 1,
        rights: 'owner policy test',
        trustClass: 'B',
      },
      market: {
        key: 'us-online',
        country: 'US',
        region: null,
        displayName: 'United States',
        tz: 'America/New_York',
      },
      scope: {
        locale: 'en-US',
        channel: 'web',
        assortment: 'watchlist:test',
        boundaryVersion: 1,
      },
      offers: [
        {
          itemKey: 'usd-listing',
          listingKey: 'product:usd-listing',
          sellerKey: 'demo-us',
          sellerName: 'Demo US Store',
          url: 'https://demo-us.example/usd',
          title: 'MSI GeForce RTX 5060 Ti 16GB GDDR7',
          brand: 'MSI',
          mpn: 'G506T-16V2CBP',
          condition: 'new',
          terms: 'regular',
          stock: 'in_stock',
          price: '962.02',
          currency: 'USD',
          tax: 'excluded',
          shipping: null,
          locator: 'synthetic:usd',
        },
        {
          itemKey: 'rub-listing',
          listingKey: 'product:rub-listing',
          sellerKey: 'demo-us',
          sellerName: 'Demo US Store',
          url: 'https://demo-us.example/rub',
          title: 'MSI GeForce RTX 5060 Ti 16GB GDDR7',
          brand: 'MSI',
          mpn: 'G506T-16V2CBP',
          condition: 'new',
          terms: 'regular',
          stock: 'in_stock',
          price: '96202',
          currency: 'RUB',
          tax: 'excluded',
          shipping: null,
          locator: 'synthetic:rub',
        },
      ],
    };
    const rawBytes = Buffer.from(JSON.stringify(rawFeed));
    await ingestSyntheticFeed(db, rawFeed as never, { rawBytes, evidenceDir });
    const dto = await getOffers(db, {
      marketKey: 'us-online',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      asOf: '2026-12-20T15:05:00.000Z',
    });
    assert.equal(dto.market.key, 'us-online');
    const offers = dto.groups.flatMap((group) => group.offers);
    assert.equal(offers.length, 1);
    assert.equal(offers[0]!.price.currency, 'USD');
    assert.equal(offers[0]!.price.minor, '96202');
    assert.equal(offers[0]!.url, 'https://demo-us.example/usd');
    assert.equal(dto.coverage.eligibleSellers, 1);
  } finally {
    await closeDb(db);
    await target.stop();
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
