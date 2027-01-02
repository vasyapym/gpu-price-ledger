import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { renderCombinedSheet } from '../src/public-page/combined-sheet.ts';
import { loadCombinedMarketProjections } from '../src/public-page/combined-projection.ts';
import { loadMarketProjection } from '../src/public-page/market-projection.ts';
import { renderCombinedPriceSheet } from '../src/public-page/two-market-sheet.ts';
import { usRoute } from './helpers/us-fixtures.ts';
import {
  createLiveMarketFixture,
  insertSlot,
  supersedePublication,
  withFixtureTriggersDisabled,
} from './helpers/projection-fixture.ts';

test('US projection distinguishes sparse tracked pairs, comparison-first classes, later slots and honest zero-offer editions', async () => {
  const fixture = await createLiveMarketFixture('us-online');
  try {
    const empty = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(empty.status, 'no-publication');

    const day1 = '2026-01-10T15:00:00.000Z';
    const day1Verified = '2026-01-10T14:00:00.000Z';
    const beach = await insertSlot(fixture, {
      sourceKey: 'beachaudio',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: day1Verified,
      offers: [{ boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', priceMinor: '96202' }],
    });
    const hssl = await insertSlot(fixture, {
      sourceKey: 'hssl',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: day1Verified,
      offers: [{ boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', priceMinor: '96788' }],
    });
    const staples = await insertSlot(fixture, {
      sourceKey: 'staples',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: day1Verified,
      offers: [{ boardSlug: 'pny-rtx-5060-8gb-oc-dual-fan', priceMinor: '46129' }],
    });
    const asus = await insertSlot(fixture, {
      sourceKey: 'asus-eshop-us',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: day1Verified,
      offers: [{ boardSlug: 'asus-prime-rtx-5060-8gb-oc', priceMinor: '53999' }],
    });
    assert.ok(beach.publicationId && hssl.publicationId && staples.publicationId && asus.publicationId);

    const first = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(first.status, 'edition');
    if (first.status !== 'edition') return;
    const projection = first.projection;
    assert.equal(projection.kind, 'historical');
    assert.deepEqual(projection.market, {
      key: 'us-online',
      country: 'US',
      region: null,
      displayName: 'United States',
      timezone: 'America/New_York',
      tz: 'America/New_York',
      currency: 'USD',
    });
    assert.equal(projection.asOf, day1);
    assert.equal(projection.offerCount, 4);
    assert.deepEqual(
      projection.boards.map((board) => [board.board.slug, board.classification]),
      [
        ['msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', 'comparison'],
        ['pny-rtx-5060-8gb-oc-dual-fan', 'priced'],
        ['asus-prime-rtx-5060-8gb-oc', 'priced'],
      ],
    );
    const msi = projection.boards[0]!;
    assert.equal(msi.board.displayMpn, 'G506T-16V2CBP');
    assert.equal(msi.board.config.slug, 'rtx-5060-ti-16gb-gddr7-desktop');
    assert.equal(msi.board.config.model, 'GeForce RTX 5060 Ti');
    assert.deepEqual(
      msi.sources.map((source) => [source.sourceKey, source.state]),
      [
        ['beachaudio', 'eligible'],
        ['hssl', 'eligible'],
      ],
    );
    assert.equal(msi.lanes.length, 1);
    assert.equal(msi.lanes[0]!.comparable, true);
    assert.equal(msi.lanes[0]!.tax, 'excluded');
    assert.deepEqual(
      msi.lanes[0]!.sellers.map((seller) => seller.key),
      ['beachaudio', 'hssl'],
    );
    assert.deepEqual(
      msi.lanes[0]!.offers.map((offer) => [
        offer.store.key,
        offer.price.minor,
        offer.price.currency,
        offer.price.tax,
        offer.shipping,
        offer.url,
        offer.verifiedAt,
        offer.freshUntil,
      ]),
      [
        [
          'beachaudio',
          '96202',
          'USD',
          'excluded',
          null,
          usRoute('beachaudio').url,
          day1Verified,
          '2026-01-12T02:00:00.000Z',
        ],
        [
          'hssl',
          '96788',
          'USD',
          'excluded',
          null,
          usRoute('hssl').url,
          day1Verified,
          '2026-01-12T02:00:00.000Z',
        ],
      ],
    );
    const pny = projection.boards[1]!;
    assert.deepEqual(
      pny.sources.map((source) => [source.sourceKey, source.state]),
      [['staples', 'eligible']],
    );
    assert.equal(pny.board.displayMpn, 'VCG50608DFXPB1-O');
    const asusBoard = projection.boards[2]!;
    assert.deepEqual(
      asusBoard.sources.map((source) => [source.sourceKey, source.state]),
      [['asus-eshop-us', 'eligible']],
    );
    assert.equal(asusBoard.board.displayMpn, 'PRIME-RTX5060-O8G');

    // US region evidence is validated through the exact source-scoped mapping.
    const hsslStage = await fixture.db
      .selectFrom('stage')
      .select('payload')
      .where('id', '=', hssl.stageIds[0]!)
      .executeTakeFirstOrThrow();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await sql`
        update stage
        set payload = jsonb_set(payload, '{candidate,attrs,regionStatus}', to_jsonb('REGION_EVIDENCE_UNVERIFIED'::text), true)
        where id = ${hssl.stageIds[0]!}::bigint
      `.execute(trx);
    });
    const rejected = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(rejected.status, 'edition');
    if (rejected.status === 'edition') {
      assert.equal(rejected.projection.offerCount, 3);
      const rejectedMsi = rejected.projection.boards.find(
        (board) => board.board.slug === 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
      )!;
      assert.equal(
        rejectedMsi.sources.find((source) => source.sourceKey === 'hssl')!.state,
        'tracked-without-eligible-offer',
      );
    }
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('stage')
        .set({ payload: hsslStage.payload as never })
        .where('id', '=', hssl.stageIds[0]!)
        .execute();
    });

    // A later accepted slot only contains that slot's publications; a failed newer attempt is not an edition.
    const day2 = '2026-01-12T15:00:00.000Z';
    await insertSlot(fixture, {
      sourceKey: 'beachaudio',
      scheduledFor: day2,
      publishedAt: day2,
      verifiedAt: '2026-01-12T14:00:00.000Z',
      offers: [{ boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', priceMinor: '90000' }],
    });
    await insertSlot(fixture, {
      sourceKey: 'hssl',
      scheduledFor: '2026-01-15T15:00:00.000Z',
      publishedAt: '2026-01-15T15:00:00.000Z',
      status: 'failed',
    });
    const second = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(second.status, 'edition');
    if (second.status !== 'edition') return;
    assert.equal(second.projection.asOf, day2);
    assert.equal(second.projection.offerCount, 1);
    const msiSecond = second.projection.boards.find(
      (board) => board.board.slug === 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
    )!;
    assert.equal(msiSecond.classification, 'priced');
    assert.deepEqual(
      msiSecond.sources.map((source) => [source.sourceKey, source.state]),
      [
        ['beachaudio', 'eligible'],
        ['hssl', 'tracked-without-eligible-offer'],
      ],
    );
    assert.deepEqual(
      msiSecond.lanes.flatMap((lane) => lane.offers.map((offer) => offer.price.minor)),
      ['90000'],
    );
    const pnySecond = second.projection.boards.find(
      (board) => board.board.slug === 'pny-rtx-5060-8gb-oc-dual-fan',
    )!;
    assert.equal(pnySecond.classification, 'empty');
    assert.deepEqual(
      pnySecond.sources.map((source) => [source.sourceKey, source.state]),
      [['staples', 'tracked-without-eligible-offer']],
    );

    // An accepted edition with only a non-shopping observation is an honest zero-offer edition.
    const day3 = '2026-01-20T15:00:00.000Z';
    await insertSlot(fixture, {
      sourceKey: 'beachaudio',
      scheduledFor: day3,
      publishedAt: day3,
      verifiedAt: '2026-01-20T14:00:00.000Z',
      offers: [
        {
          boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
          priceMinor: '90000',
          stock: 'out',
        },
      ],
    });
    const zero = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(zero.status, 'edition');
    if (zero.status !== 'edition') return;
    assert.equal(zero.projection.asOf, day3);
    assert.equal(zero.projection.offerCount, 0);
    assert.ok(zero.projection.boards.every((board) => board.classification === 'empty'));
    assert.ok(zero.projection.boards.every((board) => board.lanes.length === 0));
    assert.ok(
      zero.projection.boards.every((board) =>
        board.sources.every((source) => source.state === 'tracked-without-eligible-offer'),
      ),
    );
  } finally {
    await fixture.cleanup();
  }
});

test('same-slot replacement, independent clocks, historical freshness and expired/future verification', async () => {
  const fixture = await createLiveMarketFixture('ru-moscow');
  try {
    const slot = '2026-02-01T15:00:00.000Z';
    const originalRegard = await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: slot,
      publishedAt: slot,
      verifiedAt: '2026-02-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000' }],
    });
    await insertSlot(fixture, {
      sourceKey: 'citilink',
      scheduledFor: slot,
      publishedAt: slot,
      verifiedAt: '2026-02-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6600000' }],
    });
    await supersedePublication(fixture.db, originalRegard.publicationId!, '2026-02-01T16:00:00.000Z');
    await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: slot,
      attempt: 2,
      publishedAt: '2026-02-01T16:00:00.000Z',
      verifiedAt: '2026-02-01T15:30:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6400000' }],
    });

    const replaced = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(replaced.status, 'edition');
    if (replaced.status !== 'edition') return;
    assert.equal(replaced.projection.asOf, '2026-02-01T16:00:00.000Z');
    const board = replaced.projection.boards.find(
      (item) => item.board.slug === 'asus-dual-rtx5060ti-o16g',
    )!;
    assert.equal(board.classification, 'comparison');
    assert.deepEqual(
      board.lanes[0]!.offers.map((offer) => [offer.store.key, offer.price.minor, offer.verifiedAt]),
      [
        ['regard', '6400000', '2026-02-01T15:30:00.000Z'],
        ['citilink', '6600000', '2026-02-01T14:00:00.000Z'],
      ],
    );

    // Later historical slot evaluated at its own asOf: expired and future-verified offers both fail closed.
    const laterSlot = '2026-02-03T15:00:00.000Z';
    await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: laterSlot,
      publishedAt: laterSlot,
      verifiedAt: '2026-02-01T15:00:00.000Z', // 48h old at asOf
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6000000' }],
    });
    await insertSlot(fixture, {
      sourceKey: 'citilink',
      scheduledFor: laterSlot,
      publishedAt: laterSlot,
      verifiedAt: '2026-02-03T16:00:00.000Z', // verification after edition clock
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6100000' }],
    });
    const later = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(later.status, 'edition');
    if (later.status !== 'edition') return;
    assert.equal(later.projection.asOf, laterSlot);
    assert.equal(later.projection.offerCount, 0);
    assert.ok(later.projection.boards.every((item) => item.classification === 'empty'));

    // Two sellers in different tax lanes are two priced observations, never a false comparison.
    const laneSlot = '2026-02-04T15:00:00.000Z';
    await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: laneSlot,
      publishedAt: laneSlot,
      verifiedAt: '2026-02-04T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000', tax: 'included' }],
    });
    await insertSlot(fixture, {
      sourceKey: 'citilink',
      scheduledFor: laneSlot,
      publishedAt: laneSlot,
      verifiedAt: '2026-02-04T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6400000', tax: 'excluded' }],
    });
    const splitLanes = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(splitLanes.status, 'edition');
    if (splitLanes.status !== 'edition') return;
    assert.equal(splitLanes.projection.offerCount, 2);
    const splitBoard = splitLanes.projection.boards.find(
      (item) => item.board.slug === 'asus-dual-rtx5060ti-o16g',
    )!;
    assert.equal(splitBoard.classification, 'priced');
    assert.equal(splitBoard.lanes.length, 2);
    assert.ok(splitBoard.lanes.every((lane) => lane.sellers.length === 1 && !lane.comparable));
  } finally {
    await fixture.cleanup();
  }
});

test('projection rejects mismatched currency, seller, board, route, region, manifest, enrollment, scope and market', async () => {
  const fixture = await createLiveMarketFixture('ru-moscow');
  try {
    const slot = '2026-03-01T15:00:00.000Z';
    const regard = await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: slot,
      publishedAt: slot,
      verifiedAt: '2026-03-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000' }],
    });
    const citilink = await insertSlot(fixture, {
      sourceKey: 'citilink',
      scheduledFor: slot,
      publishedAt: slot,
      verifiedAt: '2026-03-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6600000' }],
    });
    const baseline = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(baseline.status, 'edition');
    if (baseline.status !== 'edition') return;
    assert.equal(baseline.projection.offerCount, 2);

    const regardObsId = regard.observationIds[0]!;
    const regardStageId = regard.stageIds[0]!;
    const assertRegardExcluded = async (): Promise<void> => {
      const outcome = await loadMarketProjection(fixture.db, fixture.config);
      assert.equal(outcome.status, 'edition');
      if (outcome.status !== 'edition') return;
      assert.equal(outcome.projection.offerCount, 1);
      const offeredStores = outcome.projection.boards.flatMap((board) =>
        board.lanes.flatMap((lane) => lane.offers.map((offer) => offer.store.key)),
      );
      assert.deepEqual(offeredStores, ['citilink']);
    };

    // Currency per deployment.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx.updateTable('observation').set({ currency: 'USD' }).where('id', '=', regardObsId).execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx.updateTable('observation').set({ currency: 'RUB' }).where('id', '=', regardObsId).execute();
    });

    // Seller association and candidate seller mismatch.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const otherSeller = await trx
        .selectFrom('seller')
        .select('id')
        .where('key', '=', 'citilink:citilink')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('observation')
        .set({ seller_id: String(otherSeller.id) })
        .where('id', '=', regardObsId)
        .execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const regardSeller = await trx
        .selectFrom('seller')
        .select('id')
        .where('key', '=', 'regard:regard')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('observation')
        .set({ seller_id: String(regardSeller.id) })
        .where('id', '=', regardObsId)
        .execute();
    });

    const regardStage = await fixture.db
      .selectFrom('stage')
      .select('payload')
      .where('id', '=', regardStageId)
      .executeTakeFirstOrThrow();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await sql`
        update stage
        set payload = jsonb_set(payload, '{candidate,sellerKey}', to_jsonb('other'::text), true)
        where id = ${regardStageId}::bigint
      `.execute(trx);
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('stage')
        .set({ payload: regardStage.payload as never })
        .where('id', '=', regardStageId)
        .execute();
    });

    // Board mismatch.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const otherBoard = await trx
        .selectFrom('board')
        .innerJoin('gpu_config', 'gpu_config.id', 'board.config_id')
        .select(['board.id as boardId', 'gpu_config.id as configId'])
        .where('board.slug', '=', 'palit-rtx3060-infinity-2-oc-12gb')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('observation')
        .set({ board_id: String(otherBoard.boardId), config_id: String(otherBoard.configId) })
        .where('id', '=', regardObsId)
        .execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const originalBoard = await trx
        .selectFrom('board')
        .innerJoin('gpu_config', 'gpu_config.id', 'board.config_id')
        .select(['board.id as boardId', 'gpu_config.id as configId'])
        .where('board.slug', '=', 'asus-dual-rtx5060ti-o16g')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('observation')
        .set({ board_id: String(originalBoard.boardId), config_id: String(originalBoard.configId) })
        .where('id', '=', regardObsId)
        .execute();
    });

    // Route mismatch.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('observation')
        .set({ url: 'https://www.regard.ru/product/493607/not-the-reviewed-route' })
        .where('id', '=', regardObsId)
        .execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('observation')
        .set({ url: fixture.config.sources.regard!.items.find((item) => item.boardSlug === 'asus-dual-rtx5060ti-o16g')!.url })
        .where('id', '=', regardObsId)
        .execute();
    });

    // Region evidence.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await sql`
        update stage
        set payload = jsonb_set(payload, '{candidate,regionEvidence}', to_jsonb(''::text), true)
        where id = ${regardStageId}::bigint
      `.execute(trx);
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('stage')
        .set({ payload: regardStage.payload as never })
        .where('id', '=', regardStageId)
        .execute();
    });

    // Manifest and enrollment mismatch reject the publication before slot selection.
    const citilinkRun = await fixture.db
      .selectFrom('run')
      .select('manifest')
      .where('id', '=', citilink.runId)
      .executeTakeFirstOrThrow();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await sql`
        update run
        set manifest = jsonb_set(manifest, '{boundaryDigest}', to_jsonb(${'0'.repeat(64)}::text), true)
        where id = ${citilink.runId}::bigint
      `.execute(trx);
    });
    const manifestMismatch = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(manifestMismatch.status, 'edition');
    if (manifestMismatch.status === 'edition') assert.equal(manifestMismatch.projection.offerCount, 1);
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('run')
        .set({ manifest: citilinkRun.manifest as never })
        .where('id', '=', citilink.runId)
        .execute();
    });
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('daily_enrollment')
        .set({ boundary_digest: '0'.repeat(64) })
        .where('id', '=', regard.enrollmentId)
        .execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx
        .updateTable('daily_enrollment')
        .set({ boundary_digest: fixture.config.boundary('regard').boundaryDigest })
        .where('id', '=', regard.enrollmentId)
        .execute();
    });

    // Scope membership drift.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const scope = await trx
        .selectFrom('scope')
        .innerJoin('source', 'source.id', 'scope.source_id')
        .select('scope.id as scopeId')
        .where('source.key', '=', 'regard')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('scope')
        .set({ locale: 'en-US' })
        .where('id', '=', String(scope.scopeId))
        .execute();
    });
    await assertRegardExcluded();
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      const scope = await trx
        .selectFrom('scope')
        .innerJoin('source', 'source.id', 'scope.source_id')
        .select('scope.id as scopeId')
        .where('source.key', '=', 'regard')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('scope')
        .set({ locale: 'ru-RU' })
        .where('id', '=', String(scope.scopeId))
        .execute();
    });

    const restored = await loadMarketProjection(fixture.db, fixture.config);
    assert.equal(restored.status, 'edition');
    if (restored.status === 'edition') assert.equal(restored.projection.offerCount, 2);

    // Market identity drift fails the projection rather than becoming an empty edition.
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx.updateTable('market').set({ country: 'GB' }).where('key', '=', 'ru-moscow').execute();
    });
    const drifted = await loadMarketProjection(fixture.db, fixture.config);
    assert.deepEqual(drifted, {
      status: 'failed',
      marketKey: 'ru-moscow',
      code: 'MARKET_MISMATCH',
    });
    await withFixtureTriggersDisabled(fixture.db, async (trx) => {
      await trx.updateTable('market').set({ country: 'RU' }).where('key', '=', 'ru-moscow').execute();
    });
  } finally {
    await fixture.cleanup();
  }
});

test('combined projection uses canonical market order independent of selector and fails closed on URL or read problems', async () => {
  const rf = await createLiveMarketFixture('ru-moscow');
  const us = await createLiveMarketFixture('us-online');
  const tw = await createLiveMarketFixture('tw-online');
  const kr = await createLiveMarketFixture('kr-online');
  const jp = await createLiveMarketFixture('jp-online');
  try {
    const rfSlot = '2026-04-01T15:00:00.000Z';
    const usSlot = '2026-04-05T15:00:00.000Z';
    await insertSlot(rf, {
      sourceKey: 'regard',
      scheduledFor: rfSlot,
      publishedAt: '2026-04-01T16:00:00.000Z',
      verifiedAt: '2026-04-01T15:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000' }],
    });
    await insertSlot(us, {
      sourceKey: 'beachaudio',
      scheduledFor: usSlot,
      publishedAt: '2026-04-05T16:00:00.000Z',
      verifiedAt: '2026-04-05T15:00:00.000Z',
      offers: [{ boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', priceMinor: '96202' }],
    });
    await insertSlot(tw, {
      sourceKey: 'sinya',
      scheduledFor: '2026-04-06T15:00:00.000Z',
      publishedAt: '2026-04-06T16:00:00.000Z',
      verifiedAt: '2026-04-06T15:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '2559000' }],
    });
    await insertSlot(jp, {
      sourceKey: 'dospara',
      scheduledFor: '2026-04-07T15:00:00.000Z',
      publishedAt: '2026-04-07T16:00:00.000Z',
      verifiedAt: '2026-04-07T15:00:00.000Z',
      offers: [{ boardSlug: 'palit-rtx3060-infinity-2-oc-12gb', priceMinor: '71800' }],
    });
    await insertSlot(kr, {
      sourceKey: 'compuzone',
      scheduledFor: '2026-04-08T15:00:00.000Z',
      publishedAt: '2026-04-08T16:00:00.000Z',
      verifiedAt: '2026-04-08T15:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '1352490' }],
    });

    const urls = {
      'us-online': us.target.url,
      'ru-moscow': rf.target.url,
      'tw-online': tw.target.url,
      'kr-online': kr.target.url,
      'jp-online': jp.target.url,
    };

    const fromRf = await loadCombinedMarketProjections({
      databaseUrls: urls,
      selectedMarketKey: 'ru-moscow',
    });
    assert.equal(fromRf.status, 'ready');
    if (fromRf.status !== 'ready') return;
    assert.deepEqual(
      fromRf.markets.map((market) => [market.market.key, market.asOf]),
      [
        ['us-online', '2026-04-05T16:00:00.000Z'],
        ['ru-moscow', '2026-04-01T16:00:00.000Z'],
        ['tw-online', '2026-04-06T16:00:00.000Z'],
        ['kr-online', '2026-04-08T16:00:00.000Z'],
        ['jp-online', '2026-04-07T16:00:00.000Z'],
      ],
    );
    assert.equal(fromRf.selectedMarketKey, 'ru-moscow');

    const fromUs = await loadCombinedMarketProjections({
      databaseUrls: urls,
      selectedMarketKey: 'us-online',
    });
    assert.equal(fromUs.status, 'ready');
    if (fromUs.status !== 'ready') return;
    assert.equal(fromUs.selectedMarketKey, 'us-online');
    assert.deepEqual(
      fromUs.markets.map((market) => market.market.key),
      ['us-online', 'ru-moscow', 'tw-online', 'kr-online', 'jp-online'],
    );
    assert.deepEqual(fromUs.markets, fromRf.markets);

    const defaulted = await loadCombinedMarketProjections({ databaseUrls: urls });
    assert.equal(defaulted.status, 'ready');
    if (defaulted.status !== 'ready') return;
    assert.equal(defaulted.selectedMarketKey, 'ru-moscow');
    assert.deepEqual(defaulted.markets, fromRf.markets);

    assert.deepEqual(
      await loadCombinedMarketProjections({
        databaseUrls: { 'us-online': us.target.url, 'ru-moscow': undefined },
        selectedMarketKey: 'ru-moscow',
      }),
      {
        status: 'failed',
        selectedMarketKey: 'ru-moscow',
        code: 'DATABASE_URL_REQUIRED',
        message: 'GPU_LEDGER_RU_DATABASE_URL is required for the combined public sheet',
        markets: [],
      },
    );
    assert.deepEqual(
      await loadCombinedMarketProjections({
        databaseUrls: { 'us-online': us.target.url, 'ru-moscow': 'not-a-url' },
        selectedMarketKey: 'ru-moscow',
      }),
      {
        status: 'failed',
        selectedMarketKey: 'ru-moscow',
        code: 'DATABASE_URL_INVALID',
        message: 'GPU_LEDGER_RU_DATABASE_URL is not a valid PostgreSQL URL',
        markets: [],
      },
    );
    assert.deepEqual(
      await loadCombinedMarketProjections({
        databaseUrls: { 'us-online': rf.target.url, 'ru-moscow': rf.target.url },
        selectedMarketKey: 'ru-moscow',
      }),
      {
        status: 'failed',
        selectedMarketKey: 'ru-moscow',
        code: 'DUPLICATE_DATABASE_URL',
        message: 'GPU_LEDGER_US_DATABASE_URL and GPU_LEDGER_RU_DATABASE_URL must name distinct market databases',
        markets: [],
      },
    );

    const swapped = await loadCombinedMarketProjections({
      databaseUrls: {
        'us-online': rf.target.url,
        'ru-moscow': us.target.url,
        'tw-online': jp.target.url,
        'kr-online': tw.target.url,
        'jp-online': kr.target.url,
      },
      selectedMarketKey: 'us-online',
    });
    assert.equal(swapped.status, 'failed');
    if (swapped.status === 'failed') {
      assert.equal(swapped.code, 'MARKET_PROJECTION_FAILED');
      assert.equal(swapped.selectedMarketKey, 'us-online');
      assert.match(swapped.message, /us-online: LEDGER_PROFILE_MISMATCH/);
      assert.match(swapped.message, /ru-moscow: LEDGER_PROFILE_MISMATCH/);
      assert.match(swapped.message, /tw-online: LEDGER_PROFILE_MISMATCH/);
      assert.match(swapped.message, /kr-online: LEDGER_PROFILE_MISMATCH/);
      assert.match(swapped.message, /jp-online: LEDGER_PROFILE_MISMATCH/);
      assert.deepEqual(
        swapped.markets.map((market) => [market.marketKey, market.status]),
        [
          ['us-online', 'failed'],
          ['ru-moscow', 'failed'],
          ['tw-online', 'failed'],
          ['kr-online', 'failed'],
          ['jp-online', 'failed'],
        ],
      );
      for (const market of swapped.markets) {
        if (market.status === 'failed') assert.equal(market.code, 'LEDGER_PROFILE_MISMATCH');
      }
    }

    const readFailure = await loadCombinedMarketProjections({
      databaseUrls: {
        'us-online': 'postgres://postgres:postgres@127.0.0.1:1/postgres',
        'ru-moscow': rf.target.url,
        'tw-online': tw.target.url,
        'kr-online': kr.target.url,
        'jp-online': jp.target.url,
      },
      selectedMarketKey: 'ru-moscow',
    });
    assert.equal(readFailure.status, 'failed');
    if (readFailure.status === 'failed') {
      assert.equal(readFailure.code, 'MARKET_PROJECTION_FAILED');
      assert.match(readFailure.message, /us-online: READ_FAILED/);
      assert.doesNotMatch(readFailure.message, /postgres:\/\/|postgres:postgres/);
      const usOutcome = readFailure.markets.find((market) => market.marketKey === 'us-online');
      assert.equal(usOutcome?.status, 'failed');
      if (usOutcome?.status === 'failed') assert.equal(usOutcome.code, 'READ_FAILED');
    }

    await withFixtureTriggersDisabled(us.db, async (trx) => {
      await trx.deleteFrom('publication').execute();
    });
    const notReady = await loadCombinedMarketProjections({
      databaseUrls: urls,
      selectedMarketKey: 'ru-moscow',
    });
    assert.equal(notReady.status, 'not-ready');
    if (notReady.status === 'not-ready') {
      assert.deepEqual(
        notReady.markets.map((market) => [market.marketKey, market.status]),
        [
          ['us-online', 'no-publication'],
          ['ru-moscow', 'edition'],
          ['tw-online', 'edition'],
          ['kr-online', 'edition'],
          ['jp-online', 'edition'],
        ],
      );
    }
    const partial = await renderCombinedSheet({
      databaseUrls: urls,
      selectedMarketKey: 'ru-moscow',
      generatedAt: '2026-04-09T00:00:00.000Z',
      render: (facts) => {
        assert.deepEqual(facts.markets.map((market) => market.market.key), [
          'ru-moscow',
          'tw-online',
          'kr-online',
          'jp-online',
        ]);
        assert.deepEqual(facts.missingMarkets, ['us-online']);
        return renderCombinedPriceSheet(facts);
      },
    });
    assert.match(partial.document, /No accepted publication yet for United States\./);
    assert.match(partial.document, /id="ru-moscow"/);
    assert.doesNotMatch(partial.document, /id="us-online"/);
  } finally {
    await rf.cleanup();
    await us.cleanup();
    await tw.cleanup();
    await kr.cleanup();
    await jp.cleanup();
  }
});
