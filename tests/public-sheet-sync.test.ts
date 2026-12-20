import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PublicSheetDeliveryError,
  type CombinedPriceSheetRenderer,
  type CombinedSheetFacts,
  type PublicSheetArtifact,
} from '../src/public-page/combined-sheet.ts';
import { productionPublicSheetMode, type PublicSheetMode } from '../src/public-page/production-sheet.ts';
import {
  syncPublishedPortfolioSheet,
  syncPublishedPortfolioSheetAfterPublication,
} from '../scripts/lib/public-sheet-sync.ts';
import {
  createLiveMarketFixture,
  insertSlot,
} from './helpers/projection-fixture.ts';

const git = process.platform === 'darwin' && existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';

function gitRun(cwd: string, args: string[]): string {
  const result = spawnSync(git, args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
  return result.stdout.trim();
}

async function createTempPortfolio(initialContent: string) {
  const parent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-sheet-sync-'));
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
    remote,
    sheetPath,
    async commitCount(): Promise<number> {
      return Number(gitRun(repo, ['rev-list', '--count', 'HEAD']));
    },
    async cleanup(): Promise<void> {
      await rm(parent, { recursive: true, force: true });
    },
  };
}

function stubCombinedRenderer(variant: string): CombinedPriceSheetRenderer {
  return (facts: CombinedSheetFacts): PublicSheetArtifact => {
    const asOf = facts.markets
      .map((market) => market.asOf)
      .sort()
      .at(-1)!;
    const offers = facts.markets.reduce((total, market) => total + market.offerCount, 0);
    const document = `<!doctype html><html><body><main data-variant="${variant}">${facts.markets
      .map(
        (market) =>
          `<section data-market="${market.market.key}" data-asof="${market.asOf}" data-offers="${market.offerCount}"></section>`,
      )
      .join('')}</main><footer class="imprint">Generated ${facts.generatedAt}</footer></body></html>`;
    return { document, asOf, offers };
  };
}

function combinedMode(render: CombinedPriceSheetRenderer): PublicSheetMode {
  return { kind: 'combined', render };
}

test('combined sync keeps canonical ordering in both selector directions, preserves no-op, saves zero-offer edition and fails closed on counterpart problems', async () => {
  const rf = await createLiveMarketFixture('ru-moscow');
  const us = await createLiveMarketFixture('us-online');
  const portfolio = await createTempPortfolio('<!doctype html><html><body>old portfolio</body></html>');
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

    assert.equal(productionPublicSheetMode().kind, 'combined');

    const envFromRf = {
      GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath,
      GPU_LEDGER_MARKET: 'ru-moscow',
      GPU_LEDGER_OTHER_DATABASE_URL: us.target.url,
    };
    const first = await syncPublishedPortfolioSheet(rf.target.url, {
      env: envFromRf,
      mode: combinedMode(stubCombinedRenderer('v1')),
    });
    assert.equal(first, 'updated');
    assert.equal(await portfolio.commitCount(), 2);
    const updated = await readFile(portfolio.sheetPath, 'utf8');
    assert.match(updated, /data-variant="v1"/);
    assert.ok(updated.indexOf('data-market="us-online"') < updated.indexOf('data-market="ru-moscow"'));
    assert.match(updated, /data-market="us-online" data-asof="2026-04-05T16:00:00.000Z" data-offers="1"/);
    assert.match(updated, /data-market="ru-moscow" data-asof="2026-04-01T16:00:00.000Z" data-offers="1"/);
    assert.equal(
      gitRun(portfolio.repo, ['show', 'HEAD:portfolio/shell/public/gpu-price-ledger/index.html']),
      updated.trim(),
    );

    // Reverse selector direction renders the same canonical document; only the imprint changes.
    const mtimeBefore = (await stat(portfolio.sheetPath, { bigint: true })).mtimeNs;
    await new Promise((resolve) => setTimeout(resolve, 15));
    const envFromUs = {
      GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath,
      GPU_LEDGER_MARKET: 'us-online',
      GPU_LEDGER_OTHER_DATABASE_URL: rf.target.url,
    };
    const second = await syncPublishedPortfolioSheet(us.target.url, {
      env: envFromUs,
      mode: combinedMode(stubCombinedRenderer('v1')),
    });
    assert.equal(second, 'unchanged');
    assert.equal(await portfolio.commitCount(), 2);
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal((await stat(portfolio.sheetPath, { bigint: true })).mtimeNs, mtimeBefore);
    assert.equal(
      gitRun(portfolio.repo, ['status', '--porcelain', '--', 'portfolio/shell/public/gpu-price-ledger/index.html']),
      '',
    );

    const missingEnv = {
      GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath,
      GPU_LEDGER_MARKET: 'ru-moscow',
    };
    await assert.rejects(
      () =>
        syncPublishedPortfolioSheet(rf.target.url, {
          env: missingEnv,
          mode: combinedMode(stubCombinedRenderer('v1')),
        }),
      (error: unknown) =>
        error instanceof PublicSheetDeliveryError &&
        error.code === 'COUNTERPART_DATABASE_URL_REQUIRED' &&
        /GPU_LEDGER_OTHER_DATABASE_URL/.test(error.message),
    );
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal(await portfolio.commitCount(), 2);

    await assert.rejects(
      () =>
        syncPublishedPortfolioSheet(rf.target.url, {
          env: { ...missingEnv, GPU_LEDGER_OTHER_DATABASE_URL: 'not-a-url' },
          mode: combinedMode(stubCombinedRenderer('v1')),
        }),
      (error: unknown) =>
        error instanceof PublicSheetDeliveryError &&
        error.code === 'COUNTERPART_DATABASE_URL_INVALID',
    );
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal(await portfolio.commitCount(), 2);

    // A counterpart read failure preserves the last correct portfolio file.
    await assert.rejects(
      () =>
        syncPublishedPortfolioSheet(rf.target.url, {
          env: {
            ...missingEnv,
            GPU_LEDGER_OTHER_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/postgres',
          },
          mode: combinedMode(stubCombinedRenderer('v1')),
        }),
      (error: unknown) => {
        assert.ok(error instanceof PublicSheetDeliveryError);
        assert.equal(error.code, 'MARKET_PROJECTION_FAILED');
        assert.match(error.message, /us-online: READ_FAILED/);
        assert.doesNotMatch(error.message, /postgres:\/\/|postgres:postgres/);
        return true;
      },
    );
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal(await portfolio.commitCount(), 2);

    // A sync failure after a committed publication is reported separately, not thrown or mislabeled.
    const deliveryLogs: string[] = [];
    const publicationResult = { exitCode: 0, body: { publicationId: '1' } };
    const delivery = await syncPublishedPortfolioSheetAfterPublication({
      databaseUrl: rf.target.url,
      marketKey: 'ru-moscow',
      env: missingEnv,
      mode: combinedMode(stubCombinedRenderer('v1')),
      log: (message) => deliveryLogs.push(message),
    });
    assert.equal(delivery, 'failed');
    assert.equal(publicationResult.exitCode, 0);
    assert.match(deliveryLogs[0] ?? '', /Public price sheet sync failed: GPU_LEDGER_OTHER_DATABASE_URL is required/);
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal(await portfolio.commitCount(), 2);

    // The explicit legacy RF-only mode cannot overwrite the sheet for a US publication.
    await assert.rejects(
      () =>
        syncPublishedPortfolioSheet(us.target.url, {
          env: envFromUs,
          mode: { kind: 'legacy-single' },
        }),
      (error: unknown) =>
        error instanceof PublicSheetDeliveryError &&
        error.code === 'RENDER_FAILED' &&
        /PUBLIC_SHEET_MARKET_UNSUPPORTED/.test(error.message),
    );
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), updated);
    assert.equal(await portfolio.commitCount(), 2);

    // An honest accepted zero-offer edition is a valid update, not a failed read.
    const zeroSlot = '2026-04-10T15:00:00.000Z';
    await insertSlot(us, {
      sourceKey: 'beachaudio',
      scheduledFor: zeroSlot,
      publishedAt: zeroSlot,
      verifiedAt: '2026-04-10T14:00:00.000Z',
      offers: [
        {
          boardSlug: 'msi-rtx-5060-ti-16gb-ventus-2x-oc-black-plus',
          priceMinor: '96202',
          stock: 'out',
        },
      ],
    });
    const zeroOutcome = await syncPublishedPortfolioSheet(rf.target.url, {
      env: envFromRf,
      mode: combinedMode(stubCombinedRenderer('v2')),
    });
    assert.equal(zeroOutcome, 'updated');
    assert.equal(await portfolio.commitCount(), 3);
    const zeroDocument = await readFile(portfolio.sheetPath, 'utf8');
    assert.match(zeroDocument, /data-variant="v2"/);
    assert.match(
      zeroDocument,
      /data-market="us-online" data-asof="2026-04-10T15:00:00.000Z" data-offers="0"/,
    );
  } finally {
    await portfolio.cleanup();
    await rf.cleanup();
    await us.cleanup();
  }
});

test('explicit legacy RF-only sync works unchanged, ignores only the generated footer and preserves path-specific commit behavior', async () => {
  const fixture = await createLiveMarketFixture('ru-moscow');
  const portfolio = await createTempPortfolio('<!doctype html><html><body>old portfolio</body></html>');
  try {
    const slot = '2026-05-01T15:00:00.000Z';
    await insertSlot(fixture, {
      sourceKey: 'regard',
      scheduledFor: slot,
      publishedAt: slot,
      verifiedAt: '2026-05-01T14:00:00.000Z',
      offers: [{ boardSlug: 'asus-dual-rtx5060ti-o16g', priceMinor: '6543207' }],
    });
    const env = { GPU_LEDGER_PORTFOLIO_SHEET: portfolio.sheetPath };
    const first = await syncPublishedPortfolioSheet(fixture.target.url, { marketKey: 'ru-moscow', env, mode: { kind: 'legacy-single' } });
    assert.equal(first, 'updated');
    assert.equal(await portfolio.commitCount(), 2);
    const document = await readFile(portfolio.sheetPath, 'utf8');
    assert.match(document, /65 432,07 ₽/);

    // Replace only the generated footer in the working file; the next render must not rewrite or commit.
    const footerChanged = document.replace(
      /<footer class="imprint">[\s\S]*?<\/footer>/,
      '<footer class="imprint">Different generated imprint</footer>',
    );
    assert.notEqual(footerChanged, document);
    await writeFile(portfolio.sheetPath, footerChanged, 'utf8');
    const mtimeBefore = (await stat(portfolio.sheetPath, { bigint: true })).mtimeNs;
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await syncPublishedPortfolioSheet(fixture.target.url, { marketKey: 'ru-moscow', env, mode: { kind: 'legacy-single' } });
    assert.equal(second, 'unchanged');
    assert.equal(await portfolio.commitCount(), 2);
    assert.equal(await readFile(portfolio.sheetPath, 'utf8'), footerChanged);
    assert.equal((await stat(portfolio.sheetPath, { bigint: true })).mtimeNs, mtimeBefore);
    assert.equal(
      gitRun(portfolio.repo, ['log', '-1', '--format=%s']),
      'feat: update GPU price sheet from ledger (2026-05-01T15:00:00.000Z, 1 offers)',
    );
    // Only the sheet path is committed; unrelated working-tree files are left alone.
    await writeFile(path.join(portfolio.repo, 'unrelated.txt'), 'not part of sync\n', 'utf8');
    const third = await syncPublishedPortfolioSheet(fixture.target.url, { marketKey: 'ru-moscow', env, mode: { kind: 'legacy-single' } });
    assert.equal(third, 'unchanged');
    assert.equal(await portfolio.commitCount(), 2);
    assert.equal(
      gitRun(portfolio.repo, ['status', '--porcelain', '--', 'unrelated.txt']),
      '?? unrelated.txt',
    );
  } finally {
    await portfolio.cleanup();
    await fixture.cleanup();
  }
});
