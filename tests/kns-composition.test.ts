import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDb, createDb } from '../src/db.ts';
import { migrateToLatest } from '../src/db/migrate.ts';
import { provisionReviewedLedger } from '../src/domain/daily-ledger.ts';
import { SimulationClock } from '../src/domain/daily-simulation.ts';
import { loadReviewedConfig, type ReviewedDeploymentKey } from '../src/domain/reviewed-config.ts';
import { runWithWriterSession } from '../src/domain/writer-session.ts';
import {
  composeMarketProjection,
  loadContributorSnapshot,
  loadMarketProjection,
} from '../src/public-page/market-projection.ts';
import {
  loadCombinedMarketProjections,
  resolveCombinedConnectionPlan,
  type ActiveContributorMap,
} from '../src/public-page/combined-projection.ts';
import { renderCombinedSheet } from '../src/public-page/combined-sheet.ts';
import {
  syncPublishedPortfolioSheet,
  syncPublishedPortfolioSheetAfterPublication,
} from '../scripts/lib/public-sheet-sync.ts';
import { createFixtureDatabase, type DatabaseTarget } from '../scripts/lib/embedded-db.ts';
import {
  createLiveMarketFixture,
  insertSlot,
  supersedePublication,
  withFixtureTriggersDisabled,
  type ProjectionMarketFixture,
} from './helpers/projection-fixture.ts';

const ACTIVE_WITH_SUPPLEMENT: ActiveContributorMap = {
  'ru-moscow': ['ru-moscow', 'ru-moscow-r5'],
  'us-online': ['us-online'],
};

async function createLiveDeploymentFixture(
  deploymentKey: ReviewedDeploymentKey,
): Promise<ProjectionMarketFixture> {
  const target = await createFixtureDatabase();
  const db = createDb(target.url);
  try {
    await migrateToLatest(db, path.resolve('db/migrations'));
    const marketKey = deploymentKey === 'ru-moscow-r5' ? 'ru-moscow' : deploymentKey;
    const config = await loadReviewedConfig({ marketKey, deploymentKey });
    const clock = new SimulationClock('2026-12-20T15:00:00.000Z');
    const opened = await runWithWriterSession(
      target.url,
      { requireSchema: true, verifyClock: false },
      (session) =>
        provisionReviewedLedger(
          session,
          { profile: 'live', clock, config },
          { actor: 'test', reason: `live ${deploymentKey} projection fixture` },
        ),
    );
    if (opened.busy) throw new Error('unexpected busy provisioning fixture');
    return {
      target,
      db,
      config,
      marketKey,
      async cleanup() {
        await closeDb(db);
        await target.stop();
      },
    };
  } catch (error) {
    await closeDb(db);
    await target.stop().catch(() => {});
    throw error;
  }
}

async function createUsFixture(): Promise<ProjectionMarketFixture> {
  const fixture = await createLiveMarketFixture('us-online');
  await insertSlot(fixture, {
    sourceKey: 'beachaudio',
    scheduledFor: '2026-04-05T15:00:00.000Z',
    publishedAt: '2026-04-05T16:00:00.000Z',
    verifiedAt: '2026-04-05T15:00:00.000Z',
    offers: [{ boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus', priceMinor: '96202' }],
  });
  return fixture;
}

const git = process.platform === 'darwin' && existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';

function gitRun(cwd: string, args: string[]): string {
  const result = spawnSync(git, args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
  return result.stdout.trim();
}

async function createTempPortfolio(initialContent: string) {
  const parent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-r5-sheet-sync-'));
  const remote = path.join(parent, 'remote.git');
  const repo = path.join(parent, 'portfolio');
  const sheetPath = path.join(repo, 'portfolio/shell/public/gpu-price-ledger/index.html');
  await mkdir(path.dirname(sheetPath), { recursive: true });
  gitRun(parent, ['init', '--bare', remote]);
  gitRun(repo, ['init', '-b', 'main']);
  gitRun(repo, ['config', 'user.email', 'test@example.invalid']);
  gitRun(repo, ['config', 'user.name', 'Projection Test']);
  await writeFile(sheetPath, initialContent, 'utf8');
  gitRun(repo, ['add', '--', 'portfolio/shell/public/gpu-price-ledger/index.html']);
  gitRun(repo, ['commit', '-m', 'initial portfolio']);
  gitRun(repo, ['remote', 'add', 'origin', remote]);
  gitRun(repo, ['push', '-u', 'origin', 'main']);
  return {
    parent,
    repo,
    sheetPath,
    async commitCount(): Promise<number> {
      return Number(gitRun(repo, ['rev-list', '--count', 'HEAD']));
    },
    async cleanup(): Promise<void> {
      await rm(parent, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

test('common market cut composes one ASUS board from two contributors: tax lanes, sellers, stale gaps and catalog precedence', async () => {
  const original = await createLiveDeploymentFixture('ru-moscow');
  const supplement = await createLiveDeploymentFixture('ru-moscow-r5');
  const us = await createUsFixture();
  try {
    const day1 = '2026-04-01T15:00:00.000Z';
    const day2 = '2026-04-02T15:00:00.000Z';
    const verifiedOriginal = '2026-04-01T15:00:00.000Z';
    await insertSlot(original, {
      sourceKey: 'regard',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: verifiedOriginal,
      offers: [
        {
          boardSlug: 'asus-dual-rtx5060ti-o16g',
          priceMinor: '6500000',
          tax: 'unknown',
        },
        {
          boardSlug: 'palit-rtx3060-infinity-2-oc-12gb',
          priceMinor: '5199000',
          tax: 'unknown',
        },
      ],
    });
    const supplementSlot = await insertSlot(supplement, {
      sourceKey: 'kns',
      scheduledFor: day2,
      publishedAt: day2,
      verifiedAt: day2,
      offers: [
        {
          boardSlug: 'asus-dual-rtx5060ti-o16g',
          priceMinor: '12269900',
          tax: 'included',
        },
      ],
    });
    assert.ok(supplementSlot.publicationId);

    const separated = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(separated.status, 'ready');
    if (separated.status !== 'ready') return;
    const moscow = separated.markets[1];
    assert.equal(moscow.market.key, 'ru-moscow');
    assert.equal(moscow.asOf, day2);
    // One board identity appears once and retains all original market boards in catalog precedence.
    assert.deepEqual(
      moscow.boards.map((board) => board.board.slug),
      [
        'palit-rtx3060-infinity-2-oc-12gb',
        'asus-dual-rtx5060ti-o16g',
        'gigabyte-rtx5070ti-gaming-oc-16gb',
      ],
    );
    const asus = moscow.boards.find((board) => board.board.slug === 'asus-dual-rtx5060ti-o16g')!;
    assert.equal(asus.sources.length, 3);
    assert.deepEqual(
      asus.sources.map((source) => [source.sourceKey, source.storeName, source.state]),
      [
        ['regard', 'Регард', 'eligible'],
        ['citilink', 'Ситилинк', 'tracked-without-eligible-offer'],
        ['kns', 'KNS', 'eligible'],
      ],
    );
    // Separate tax lanes: unknown and included are not compared; sellers distinct across all observations.
    assert.equal(asus.lanes.length, 2);
    const includedLane = asus.lanes.find((lane) => lane.tax === 'included')!;
    const unknownLane = asus.lanes.find((lane) => lane.tax === 'unknown')!;
    assert.equal(includedLane.comparable, false);
    assert.deepEqual(includedLane.sellers.map((seller) => seller.key), ['kns']);
    assert.equal(includedLane.offers[0]?.price.minor, '12269900');
    assert.equal(unknownLane.comparable, false);
    assert.deepEqual(unknownLane.sellers.map((seller) => seller.key), ['regard']);
    assert.equal(asus.classification, 'priced');

    // Compatible tax evidence puts all three sellers in one comparable lane.
    await supersedePublication(supplement.db, supplementSlot.publicationId!, day2);
    await insertSlot(supplement, {
      sourceKey: 'kns',
      scheduledFor: day2,
      attempt: 2,
      publishedAt: day2,
      verifiedAt: day2,
      offers: [
        {
          boardSlug: 'asus-dual-rtx5060ti-o16g',
          priceMinor: '12269900',
          tax: 'unknown',
        },
      ],
    });
    const comparable = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(comparable.status, 'ready');
    if (comparable.status !== 'ready') return;
    const comparableAsus = comparable.markets[1].boards.find(
      (board) => board.board.slug === 'asus-dual-rtx5060ti-o16g',
    )!;
    assert.equal(comparableAsus.lanes.length, 1);
    assert.equal(comparableAsus.lanes[0]?.comparable, true);
    assert.deepEqual(comparableAsus.lanes[0]?.sellers.map((seller) => seller.key), [
      'kns',
      'regard',
    ]);
    // Comparison boards sort before priced boards; original precedence retained inside each class.
    assert.deepEqual(
      comparable.markets[1].boards.map((board) => [board.board.slug, board.classification]),
      [
        ['asus-dual-rtx5060ti-o16g', 'comparison'],
        ['palit-rtx3060-infinity-2-oc-12gb', 'priced'],
        ['gigabyte-rtx5070ti-gaming-oc-16gb', 'empty'],
      ],
    );

    // Selected supplement direction uses DATABASE_URL=supplement and PRIMARY=same-market original.
    const selectedSupplement = await loadCombinedMarketProjections({
      databaseUrl: supplement.target.url,
      marketKey: 'ru-moscow',
      deploymentKey: 'ru-moscow-r5',
      otherDatabaseUrl: us.target.url,
      primaryDatabaseUrl: original.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(selectedSupplement.status, 'ready');
    if (selectedSupplement.status === 'ready') {
      assert.deepEqual(selectedSupplement.markets, comparable.markets);
    }
    // Selected original against supplement database must fail ledger identity validation.
    const swapped = await loadCombinedMarketProjections({
      databaseUrl: supplement.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: original.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(swapped.status, 'failed');
    if (swapped.status === 'failed') {
      assert.equal(swapped.code, 'MARKET_PROJECTION_FAILED');
      const failedMoscow = swapped.markets.find((market) => market.marketKey === 'ru-moscow');
      assert.equal(failedMoscow?.status, 'failed');
      if (failedMoscow?.status === 'failed') assert.equal(failedMoscow.code, 'LEDGER_PROFILE_MISMATCH');
    }
  } finally {
    await original.cleanup();
    await supplement.cleanup();
    await us.cleanup();
  }
});

test('historical expiry equality and later market-cut loss preserve gaps using existing freshness semantics', async () => {
  const original = await createLiveDeploymentFixture('ru-moscow');
  const supplement = await createLiveDeploymentFixture('ru-moscow-r5');
  const us = await createUsFixture();
  try {
    const verifiedMs = Date.parse('2026-04-01T15:00:00.000Z');
    const expiryMs = verifiedMs + 36 * 60 * 60 * 1000;
    const originalSlot = await insertSlot(original, {
      sourceKey: 'regard',
      scheduledFor: '2026-04-01T15:00:00.000Z',
      publishedAt: '2026-04-01T15:00:00.000Z',
      verifiedAt: new Date(verifiedMs).toISOString(),
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000', tax: 'included' }],
    });
    assert.ok(originalSlot.publicationId);
    await insertSlot(supplement, {
      sourceKey: 'kns',
      scheduledFor: '2026-04-02T15:00:00.000Z',
      publishedAt: new Date(expiryMs - 1).toISOString(),
      verifiedAt: new Date(expiryMs - 1).toISOString(),
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '12269900', tax: 'included' }],
    });
    const beforeExpiry = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(beforeExpiry.status, 'ready');
    if (beforeExpiry.status !== 'ready') return;
    const asusBefore = beforeExpiry.markets[1].boards.find(
      (board) => board.board.slug === 'asus-dual-rtx5060ti-o16g',
    )!;
    assert.equal(asusBefore.lanes[0]?.offers.length, 2);
    assert.deepEqual(asusBefore.sources.map((source) => [source.sourceKey, source.state]), [
      ['regard', 'eligible'],
      ['citilink', 'tracked-without-eligible-offer'],
      ['kns', 'eligible'],
    ]);
    assert.equal(beforeExpiry.markets[1].asOf, new Date(expiryMs - 1).toISOString());

    // A later market cut exactly at verifiedAt + 36h expires the original offer (strict boundary loss).
    const supplementSlot = await insertSlot(supplement, {
      sourceKey: 'kns',
      scheduledFor: '2026-04-03T01:00:00.000Z',
      publishedAt: new Date(expiryMs).toISOString(),
      verifiedAt: new Date(expiryMs).toISOString(),
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '12269900', tax: 'included' }],
    });
    assert.ok(supplementSlot.publicationId);
    const atBoundary = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(atBoundary.status, 'ready');
    if (atBoundary.status !== 'ready') return;
    const asusBoundary = atBoundary.markets[1].boards.find(
      (board) => board.board.slug === 'asus-dual-rtx5060ti-o16g',
    )!;
    assert.equal(atBoundary.markets[1].asOf, new Date(expiryMs).toISOString());
    assert.deepEqual(asusBoundary.lanes[0]?.offers.map((offer) => offer.price.minor), ['12269900']);
    assert.deepEqual(asusBoundary.sources.map((source) => [source.sourceKey, source.state]), [
      ['regard', 'tracked-without-eligible-offer'],
      ['citilink', 'tracked-without-eligible-offer'],
      ['kns', 'eligible'],
    ]);
    assert.equal(atBoundary.markets[1].offerCount, 1);

    // Losing a higher-priced later publication is not a "current" cut; keep the last valid cut.
    const isolatedOriginal = await loadContributorSnapshot(original.db, original.config);
    assert.equal(isolatedOriginal.status, 'snapshot');
    if (isolatedOriginal.status === 'snapshot') {
      const single = composeMarketProjection([isolatedOriginal], original.config);
      assert.equal(single.status, 'edition');
      if (single.status === 'edition') {
        assert.equal(single.projection.asOf, '2026-04-01T15:00:00.000Z');
        assert.equal(single.projection.offerCount, 1);
      }
    }
  } finally {
    await original.cleanup();
    await supplement.cleanup();
    await us.cleanup();
  }
});

test('connection roles are closed: no supplemental variable by default, role-specific supplement URLs, no fourth connection', async () => {
  const defaultPlan = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://selected',
    marketKey: 'ru-moscow',
    otherDatabaseUrl: 'postgres://other',
    primaryDatabaseUrl: undefined,
    ruSupplementDatabaseUrl: undefined,
  });
  assert.equal(defaultPlan.ok, true);
  if (defaultPlan.ok) {
    assert.deepEqual(defaultPlan.plan.urls, {
      'ru-moscow': 'postgres://selected',
      'us-online': 'postgres://other',
    });
  }

  const originalWithActiveSupplement = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://ru-original',
    marketKey: 'ru-moscow',
    otherDatabaseUrl: 'postgres://us-original',
    ruSupplementDatabaseUrl: undefined,
    activeContributors: ACTIVE_WITH_SUPPLEMENT,
  });
  assert.equal(originalWithActiveSupplement.ok, false);
  if (!originalWithActiveSupplement.ok) {
    assert.equal(originalWithActiveSupplement.code, 'RU_SUPPLEMENT_DATABASE_URL_REQUIRED');
  }

  const supplementSelected = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://ru-supplement',
    marketKey: 'ru-moscow',
    deploymentKey: 'ru-moscow-r5',
    otherDatabaseUrl: 'postgres://us-original',
    primaryDatabaseUrl: undefined,
    activeContributors: ACTIVE_WITH_SUPPLEMENT,
  });
  assert.equal(supplementSelected.ok, false);
  if (!supplementSelected.ok) {
    assert.equal(supplementSelected.code, 'PRIMARY_DATABASE_URL_REQUIRED');
  }

  const activeThree = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://ru-supplement',
    marketKey: 'ru-moscow',
    deploymentKey: 'ru-moscow-r5',
    otherDatabaseUrl: 'postgres://us-original',
    primaryDatabaseUrl: 'postgres://ru-original',
    activeContributors: ACTIVE_WITH_SUPPLEMENT,
  });
  assert.equal(activeThree.ok, true);
  if (activeThree.ok) {
    assert.deepEqual(activeThree.plan.urls, {
      'ru-moscow': 'postgres://ru-original',
      'ru-moscow-r5': 'postgres://ru-supplement',
      'us-online': 'postgres://us-original',
    });
  }

  const usSelectedWithMoscowSupplement = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://us-original',
    marketKey: 'us-online',
    otherDatabaseUrl: 'postgres://ru-original',
    ruSupplementDatabaseUrl: 'postgres://ru-supplement',
    activeContributors: ACTIVE_WITH_SUPPLEMENT,
  });
  assert.equal(usSelectedWithMoscowSupplement.ok, true);
  if (usSelectedWithMoscowSupplement.ok) {
    assert.deepEqual(usSelectedWithMoscowSupplement.plan.urls, {
      'us-online': 'postgres://us-original',
      'ru-moscow': 'postgres://ru-original',
      'ru-moscow-r5': 'postgres://ru-supplement',
    });
  }

  // Selected supplement is not public before activation; no supplemental connection required.
  const beforeActivation = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://ru-supplement',
    marketKey: 'ru-moscow',
    deploymentKey: 'ru-moscow-r5',
    otherDatabaseUrl: 'postgres://us-original',
  });
  assert.equal(beforeActivation.ok, false);
  if (!beforeActivation.ok) {
    assert.equal(beforeActivation.code, 'DEPLOYMENT_NOT_PUBLIC_CONTRIBUTOR');
  }
  const usPlan = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://us',
    marketKey: 'us-online',
    otherDatabaseUrl: 'postgres://ru',
  });
  assert.equal(usPlan.ok, true);
  if (usPlan.ok) {
    assert.deepEqual(usPlan.plan.urls, {
      'us-online': 'postgres://us',
      'ru-moscow': 'postgres://ru',
    });
  }

  const badMap = resolveCombinedConnectionPlan({
    databaseUrl: 'postgres://ru',
    marketKey: 'ru-moscow',
    otherDatabaseUrl: 'postgres://us',
    activeContributors: {
      'ru-moscow': ['us-online'],
      'us-online': ['us-online'],
    },
  });
  assert.equal(badMap.ok, false);
  if (!badMap.ok) assert.equal(badMap.code, 'ACTIVE_CONTRIBUTOR_CONFIG_INVALID');
});

test('page:sync script reports supplemental deferral before requiring DATABASE_URL', () => {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    GPU_LEDGER_MARKET: 'ru-moscow',
    GPU_LEDGER_DEPLOYMENT: 'ru-moscow-r5',
  };
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/page-sync.ts'],
    { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /public price sheet sync: deferred/);
});

test('supplemental publication delivery is deferred, public contributor set stays original, and missing active publication preserves the last sheet', async () => {
  const original = await createLiveDeploymentFixture('ru-moscow');
  const supplement = await createLiveDeploymentFixture('ru-moscow-r5');
  const us = await createUsFixture();
  const portfolio = await createTempPortfolio('<!doctype html><html><body>last correct sheet</body></html>');
  try {
    const day1 = '2026-04-01T15:00:00.000Z';
    await insertSlot(original, {
      sourceKey: 'regard',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: '2026-04-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6500000', tax: 'included' }],
    });
    await insertSlot(supplement, {
      sourceKey: 'kns',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: '2026-04-01T14:00:00.000Z',
      offers: [
        {
          boardSlug: 'asus-dual-rtx5060ti-o16g',
          priceMinor: '12269900',
          tax: 'included',
          stock: 'out',
        },
      ],
    });
    const initial = await readFile(portfolio.sheetPath, 'utf8');
    const deferred = await syncPublishedPortfolioSheet(supplement.target.url, {
      env: {
        GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath,
        GPU_LEDGER_MARKET: 'ru-moscow',
        GPU_LEDGER_DEPLOYMENT: 'ru-moscow-r5',
      },
    });
    assert.equal(deferred, 'deferred');
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), initial);
    assert.equal(await portfolio.commitCount(), 1);
    const logs: string[] = [];
    const postPublication = await syncPublishedPortfolioSheetAfterPublication({
      databaseUrl: supplement.target.url,
      marketKey: 'ru-moscow',
      deploymentKey: 'ru-moscow-r5',
      env: {
        GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath,
        GPU_LEDGER_MARKET: 'ru-moscow',
        GPU_LEDGER_DEPLOYMENT: 'ru-moscow-r5',
      },
      log: (message) => logs.push(message),
    });
    assert.equal(postPublication, 'deferred');
    assert.match(logs[0] ?? '', /delivery deferred/);
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), initial);
    assert.equal(await portfolio.commitCount(), 1);

    // A valid zero-offer supplement publication is an honest gap, not a failed read when active.
    const zero = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
    });
    assert.equal(zero.status, 'ready');
    if (zero.status === 'ready') {
      const asus = zero.markets[1].boards.find((board) => board.board.slug === 'asus-dual-rtx5060ti-o16g')!;
      assert.deepEqual(asus.sources.find((source) => source.sourceKey === 'kns')?.state, 'tracked-without-eligible-offer');
      assert.equal(zero.markets[1].offerCount, 1);
    }

    // Original-only public composition still renders the original two contributors only.
    const originalOnly = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
    });
    assert.equal(originalOnly.status, 'ready');
    if (originalOnly.status === 'ready') {
      const asus = originalOnly.markets[1].boards.find((board) => board.board.slug === 'asus-dual-rtx5060ti-o16g')!;
      assert.deepEqual(asus.sources.map((source) => source.sourceKey), ['regard', 'citilink']);
      assert.deepEqual(asus.lanes[0]?.offers.map((offer) => offer.price.minor), ['6500000']);
    }

    // Disabled source offers are hidden from composition while tracked source coverage remains honest.
    await insertSlot(original, {
      sourceKey: 'citilink',
      scheduledFor: day1,
      publishedAt: day1,
      verifiedAt: '2026-04-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6600000', tax: 'included' }],
    });
    await withFixtureTriggersDisabled(original.db, async (trx) => {
      await trx.updateTable('source').set({ enabled: false }).where('key', '=', 'regard').execute();
    });
    const hiddenOriginal = await loadCombinedMarketProjections({
      databaseUrl: original.target.url,
      marketKey: 'ru-moscow',
      otherDatabaseUrl: us.target.url,
    });
    assert.equal(hiddenOriginal.status, 'ready');
    if (hiddenOriginal.status === 'ready') {
      const asus = hiddenOriginal.markets[1].boards.find((board) => board.board.slug === 'asus-dual-rtx5060ti-o16g')!;
      assert.deepEqual(asus.sources.map((source) => [source.sourceKey, source.state]), [
        ['regard', 'tracked-without-eligible-offer'],
        ['citilink', 'eligible'],
      ]);
      assert.deepEqual(asus.lanes[0]?.offers.map((offer) => offer.price.minor), ['6600000']);
    }

    // Hidden active supplement contributor prevents a partial edition and preserves the last sheet.
    await withFixtureTriggersDisabled(supplement.db, async (trx) => {
      await trx.updateTable('source').set({ enabled: false }).where('key', '=', 'kns').execute();
    });
    const missing = await renderCombinedSheet({
      selectedMarketKey: 'ru-moscow',
      databaseUrl: original.target.url,
      otherDatabaseUrl: us.target.url,
      ruSupplementDatabaseUrl: supplement.target.url,
      activeContributors: ACTIVE_WITH_SUPPLEMENT,
      render: () => ({ document: 'unused', asOf: day1, offers: 0 }),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(missing instanceof Error);
    assert.equal((missing as { code?: string }).code, 'PUBLIC_SHEET_NOT_READY');
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), initial);
    assert.equal(await portfolio.commitCount(), 1);
  } finally {
    await portfolio.cleanup();
    await original.cleanup();
    await supplement.cleanup();
    await us.cleanup();
  }
});
