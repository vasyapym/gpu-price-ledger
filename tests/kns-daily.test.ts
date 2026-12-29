import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeDb, createDb, type Db } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { collectDailyCurrentDay } from '../src/domain/daily-collect.ts';
import { enrollSources, provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { inspectInterpretation, reviewInterpretation } from '../src/domain/daily-review.ts';
import type { DailyContext } from '../src/domain/daily-clock.ts';
import type { MarketConfig } from '../src/domain/market-config.ts';
import { loadMarketConfig } from '../src/domain/market-config.ts';
import { StrictKnsDailyAdapter } from '../src/sources/kns/daily-adapter.ts';
import { ScriptedAcquisition, SimulationClock, responseBytes } from '../src/domain/daily-simulation.ts';
import { getOffers } from '../src/domain/query.ts';
import { createReadContext } from '../src/domain/read-context.ts';
import { runWithWriterSession, type WriterSession } from '../src/domain/writer-session.ts';
import { createFixtureDatabase } from '../scripts/lib/embedded-db.ts';

interface KnsScenario {
  db: Db;
  config: MarketConfig;
  collect(html: string): Promise<Awaited<ReturnType<typeof collectDailyCurrentDay>>>;
  inspect(interpretationId: string): Promise<Awaited<ReturnType<typeof inspectInterpretation>>>;
  approve(interpretationId: string): Promise<Awaited<ReturnType<typeof reviewInterpretation>>>;
  cleanup(): Promise<void>;
}

async function createKnsScenario(): Promise<KnsScenario> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  const evidenceDir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-kns-scenario-'));
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const config = await loadMarketConfig('ru-moscow');
    const clock = new SimulationClock('2026-12-21T09:05:00.000Z');
    const ctx: DailyContext = {
      profile: 'simulation',
      clock,
      config,
      evidenceDir,
      simulationAdapters: { kns: new StrictKnsDailyAdapter('1.0.0') },
    };
    const runSim = async <T>(
      fn: (session: WriterSession) => Promise<T>,
      options: { initial?: boolean } = {},
    ): Promise<T> => {
      const result = await runWithWriterSession(
        target.url,
        {
          requireSchema: true,
          verifyClock: false,
          ...(options.initial ? {} : { expectedProfile: 'simulation' as const }),
        },
        fn,
      );
      if (result.busy) throw new Error('unexpected busy writer session');
      return result.value;
    };
    await runSim(
      (session) =>
        provisionReviewedLedger(session, ctx, { actor: 'test', reason: 'KNS simulation provision' }),
      { initial: true },
    );
    await runSim(
      (session) =>
        enrollSources(session, ctx, {
          start: '2026-12-21',
          endBefore: null,
          sourceKey: 'kns',
          opensLocal: '09:00',
          actor: 'test',
          reason: 'enroll KNS simulation scope',
        }),
      { initial: true },
    );
    return {
      db,
      config,
      async collect(html) {
        const bytes = Buffer.from(html, 'utf8');
        const acquisition = new ScriptedAcquisition((input) => responseBytes(input, bytes));
        return runSim((session) => collectDailyCurrentDay(session, ctx, { acquisition }));
      },
      async inspect(interpretationId) {
        return runSim((session) => inspectInterpretation(session, ctx, { interpretationId }));
      },
      async approve(interpretationId) {
        const digest = (await runSim((session) =>
          inspectInterpretation(session, ctx, { interpretationId }),
        )).reviewDigest;
        return runSim((session) =>
          reviewInterpretation(session, ctx, {
            action: 'approve',
            interpretationId,
            actor: 'owner',
            reason: 'manual KNS simulation approval',
            reviewDigest: digest,
          }),
        );
      },
      async cleanup() {
        await closeDb(db);
        await target.stop();
        await rm(evidenceDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop().catch(() => {});
    await rm(evidenceDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function baseHtml(): Promise<string> {
  return readFile(
    path.resolve('fixtures/sources/kns/pages/2026-12-21/product-758716.html'),
    'utf8',
  );
}

function once(html: string, from: string, to: string): string {
  const index = html.indexOf(from);
  assert.notEqual(index, -1, `fixture text not found: ${from.slice(0, 80)}`);
  return html.slice(0, index) + to + html.slice(index + from.length);
}

test('KNS positive traverses strict interpretation, review and qualification with exact ruble-to-kopeck and VAT result', async () => {
  const scenario = await createKnsScenario();
  try {
    const collected = await scenario.collect(await baseHtml());
    assert.equal(collected.results.length, 1);
    const result = collected.results[0]!;
    assert.equal(result.sourceKey, 'kns');
    assert.equal(result.status, 'review_required');
    assert.ok(result.interpretationId);
    const inspection = await scenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'review_required');
    assert.deepEqual(inspection.hardReasons, []);
    assert.ok(inspection.holdReasons.includes('BASELINE_REQUIRED'));
    assert.equal(inspection.canApprove, true);
    assert.equal(inspection.rows.length, 1);
    assert.equal((inspection.rows[0] as { decision: string }).decision, 'accepted');
    const approved = await scenario.approve(result.interpretationId!);
    assert.equal(approved.status, 'published');
    assert.ok(approved.publicationId);

    const observation = await sql<{
      price_minor: string | null;
      currency: string | null;
      tax: string;
      condition: string;
      terms: string;
      stock: string;
      match_kind: string;
    }>`
      select price_minor::text as price_minor, currency, tax, condition, terms, stock, match_kind
      from observation
    `.execute(scenario.db);
    assert.deepEqual(observation.rows, [
      {
        price_minor: '12269900',
        currency: 'RUB',
        tax: 'included',
        condition: 'new',
        terms: 'regular',
        stock: 'in_stock',
        match_kind: 'board',
      },
    ]);
    const offers = await getOffers(scenario.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      readContext: createReadContext('2026-12-21T09:10:00.000Z', 'saved-source-example'),
    });
    assert.equal(offers.groups.length, 1);
    assert.equal(offers.groups[0]?.tax, 'included');
    assert.equal(offers.groups[0]?.condition, 'new');
    assert.equal(offers.groups[0]?.terms, 'regular');
    assert.deepEqual(
      offers.groups[0]?.offers.map((offer) => [
        offer.store.name,
        offer.seller.name,
        offer.price.minor,
        offer.price.currency,
        offer.price.tax,
        offer.shipping,
        offer.url,
      ]),
      [
        [
          'KNS',
          'KNS',
          '12269900',
          'RUB',
          'included',
          null,
          'https://www.kns.ru/product/videokarta-asus-nvidia-geforce-rtx-5060-ti-16gb-dual-rtx5060ti-o16g/',
        ],
      ],
    );
    assert.equal(scenario.config.marketKey, 'ru-moscow');
  } finally {
    await scenario.cleanup();
  }
});

test('KNS recognized stock loss without price traverses interpretation as a complete noneligible observation, not a parser outage', async () => {
  const scenario = await createKnsScenario();
  try {
    let html = await baseHtml();
    // Remove live price and ordinary basket while retaining the explicit no-stock state.
    html = once(
      html,
      '<span class="price-val">122 699</span><span class="price-valute">руб.</span>\n            <span class="price-org">Включая НДС 22%</span>\n            <span class="price-old" data-text="136 196">136 196 руб.</span>\n            <span class="goods-sale-persent">9,91%</span>\n            <a class="legal-offer-action" href="/legal/offer">Создать оферту ЕАИСТ</a>\n            <a class="price-club-block" href="/ncd-1-1-1227/news.html"><span class="price-club">122 085</span></a>',
      '',
    );
    html = html.replace(/\s*<button[\s\S]*?<\/button>/, '');
    html = once(html, '<meta itemprop="price" content="122699">\n          ', '');
    html = once(html, '<meta itemprop="priceCurrency" content="RUB">\n          ', '');
    html = once(html, 'content="http://schema.org/InStock"', 'content="http://schema.org/OutOfStock"');
    html = once(
      html,
      '<span class="goods-status status-30">В наличии на складе</span>',
      '<span class="goods-status status-30">Нет в наличии</span>',
    );

    const collected = await scenario.collect(html);
    const result = collected.results[0]!;
    assert.equal(result.status, 'review_required', `${result.reasonCode}`);
    const inspection = await scenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'review_required');
    assert.deepEqual(inspection.hardReasons, []);
    assert.ok(inspection.holdReasons.includes('BASELINE_REQUIRED'));
    assert.equal(inspection.canApprove, true);
    const rows = inspection.rows as Array<{
      decision: string;
      reasons: string[];
      candidate: Record<string, unknown> | null;
    }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.decision, 'accepted');
    assert.deepEqual(rows[0]?.reasons, []);
    assert.equal(rows[0]?.candidate?.stock, 'out');
    assert.equal(rows[0]?.candidate?.price, null);
    assert.equal(rows[0]?.candidate?.currency, null);
    assert.equal(rows[0]?.candidate?.mpn, 'DUAL-RTX5060TI-O16G');

    const approved = await scenario.approve(result.interpretationId!);
    assert.equal(approved.status, 'published');
    const observation = await sql<{
      price_minor: string | null;
      currency: string | null;
      stock: string;
      condition: string;
      terms: string;
    }>`
      select price_minor::text as price_minor, currency, stock, condition, terms from observation
    `.execute(scenario.db);
    assert.deepEqual(observation.rows, [
      {
        price_minor: null,
        currency: null,
        stock: 'out',
        condition: 'new',
        terms: 'unknown',
      },
    ]);
    const offers = await getOffers(scenario.db, {
      marketKey: 'ru-moscow',
      configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
      boardSlug: 'asus-dual-rtx5060ti-o16g',
      readContext: createReadContext('2026-12-21T09:10:00.000Z', 'saved-source-example'),
    });
    assert.equal(offers.groups.length, 0);
  } finally {
    await scenario.cleanup();
  }
});

test('KNS nullable-price ineligible rows with stated RUB persist through interpretation and approval with observation currency null', async () => {
  const restrictedScenario = await createKnsScenario();
  try {
    const restrictedHtml = once(
      await baseHtml(),
      '        <section class="product-specs">',
      '        <p class="sale-restriction">Только для участников клуба</p>\n        <section class="product-specs">',
    );
    const collected = await restrictedScenario.collect(restrictedHtml);
    const result = collected.results[0]!;
    assert.equal(result.status, 'review_required');
    const inspection = await restrictedScenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'review_required');
    assert.deepEqual(inspection.hardReasons, []);
    const rows = inspection.rows as Array<{ decision: string; candidate: Record<string, unknown> | null }>;
    assert.equal(rows[0]?.decision, 'accepted');
    assert.equal(rows[0]?.candidate?.price, null);
    assert.equal(rows[0]?.candidate?.currency, 'RUB');
    assert.equal(rows[0]?.candidate?.terms, 'member');
    const approved = await restrictedScenario.approve(result.interpretationId!);
    assert.equal(approved.status, 'published');
    const observations = await sql<{
      price_minor: string | null;
      currency: string | null;
      terms: string;
    }>`select price_minor::text as price_minor, currency, terms from observation`.execute(
      restrictedScenario.db,
    );
    assert.deepEqual(observations.rows, [{ price_minor: null, currency: null, terms: 'member' }]);
    const stage = await sql<{
      payload: { candidate?: { price?: string | null; currency?: string | null; terms?: string } };
    }>`select payload from stage`.execute(restrictedScenario.db);
    assert.equal(stage.rows[0]?.payload.candidate?.price, null);
    assert.equal(stage.rows[0]?.payload.candidate?.currency, 'RUB');
    assert.equal(stage.rows[0]?.payload.candidate?.terms, 'member');
  } finally {
    await restrictedScenario.cleanup();
  }

  const stockScenario = await createKnsScenario();
  try {
    let html = await baseHtml();
    html = once(
      html,
      '<span class="price-val">122 699</span><span class="price-valute">руб.</span>\n            ',
      '',
    );
    html = once(html, '<meta itemprop="price" content="122699">\n          ', '');
    html = html.replace(/\s*<button[\s\S]*?<\/button>/, '');
    html = once(html, 'content="http://schema.org/InStock"', 'content="http://schema.org/OutOfStock"');
    html = once(
      html,
      '<span class="goods-status status-30">В наличии на складе</span>',
      '<span class="goods-status status-30">Нет в наличии</span>',
    );
    const collected = await stockScenario.collect(html);
    const result = collected.results[0]!;
    assert.equal(result.status, 'review_required');
    const inspection = await stockScenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'review_required');
    assert.deepEqual(inspection.hardReasons, []);
    const rows = inspection.rows as Array<{ decision: string; candidate: Record<string, unknown> | null }>;
    assert.equal(rows[0]?.decision, 'accepted');
    assert.equal(rows[0]?.candidate?.price, null);
    assert.equal(rows[0]?.candidate?.currency, 'RUB');
    assert.equal(rows[0]?.candidate?.stock, 'out');
    const approved = await stockScenario.approve(result.interpretationId!);
    assert.equal(approved.status, 'published');
    const observations = await sql<{
      price_minor: string | null;
      currency: string | null;
      stock: string;
      tax: string;
    }>`select price_minor::text as price_minor, currency, stock, tax from observation`.execute(
      stockScenario.db,
    );
    assert.deepEqual(observations.rows, [
      { price_minor: null, currency: null, stock: 'out', tax: 'included' },
    ]);
    const stage = await sql<{
      payload: { candidate?: { price?: string | null; currency?: string | null; stock?: string } };
    }>`select payload from stage`.execute(stockScenario.db);
    assert.equal(stage.rows[0]?.payload.candidate?.price, null);
    assert.equal(stage.rows[0]?.payload.candidate?.currency, 'RUB');
    assert.equal(stage.rows[0]?.payload.candidate?.stock, 'out');
  } finally {
    await stockScenario.cleanup();
  }
});

test('KNS missing region witness quarantines through qualification while unknown structure is a hard scope failure', async () => {
  const regionScenario = await createKnsScenario();
  try {
    let html = await baseHtml();
    html = once(
      html,
      '      Москва, ул. Шарикоподшипниковская, 38, стр. 1\n      <span class="header-phone">+7 (495) 626-2020</span>',
      '',
    );
    const collected = await regionScenario.collect(html);
    const result = collected.results[0]!;
    assert.equal(result.sourceKey, 'kns');
    assert.equal(result.status, 'quarantined');
    assert.ok(result.interpretationId);
    const inspection = await regionScenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'quarantined');
    assert.ok(inspection.hardReasons.includes('REGION_EVIDENCE_UNVERIFIED'));
    const rows = inspection.rows as Array<{ decision: string; candidate: Record<string, unknown> | null }>;
    assert.equal(rows[0]?.decision, 'review');
    assert.equal(rows[0]?.candidate?.regionEvidence, '');
    const staged = await sql<{ payload: { candidate?: { attrs?: Record<string, string> } } }>`
      select payload from stage
    `.execute(regionScenario.db);
    assert.equal(staged.rows[0]?.payload.candidate?.attrs?.regionStatus, 'REGION_EVIDENCE_UNVERIFIED');
  } finally {
    await regionScenario.cleanup();
  }

  const unknownScenario = await createKnsScenario();
  try {
    const collected = await unknownScenario.collect('<!doctype html><html><body><h1>Каталог</h1></body></html>');
    const result = collected.results[0]!;
    assert.equal(result.status, 'quarantined');
    assert.ok(result.interpretationId);
    const inspection = await unknownScenario.inspect(result.interpretationId!);
    assert.equal(inspection.state, 'quarantined');
    assert.ok(inspection.hardReasons.length > 0);
    assert.ok(inspection.hardReasons.some((reason) => reason === 'PRODUCT_MISMATCH' || reason === 'STRUCTURE_UNRECOGNIZED'));
  } finally {
    await unknownScenario.cleanup();
  }
});
