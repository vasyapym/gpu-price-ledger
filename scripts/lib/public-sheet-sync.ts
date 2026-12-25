import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  PublicSheetDeliveryError,
  renderCombinedSheet,
  type PublicSheetArtifact,
} from '../../src/public-page/combined-sheet.js';
import { validateMarketDatabaseUrls } from '../../src/public-page/combined-projection.js';
import {
  productionPublicSheetMode,
  type PublicSheetMode,
} from '../../src/public-page/production-sheet.js';
import { MARKETS, type MarketDatabaseUrls, type MarketKey } from '../../src/markets.js';

export type PublicSheetSyncOutcome = 'updated' | 'unchanged' | 'skipped' | 'failed';

export interface PublicSheetSyncOptions {
  databaseUrls?: MarketDatabaseUrls;
  selectedMarketKey?: MarketKey;
  mode?: PublicSheetMode;
  env?: NodeJS.ProcessEnv;
}

function gitBinary(): string {
  return process.platform === 'darwin' && existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(gitBinary(), args, { cwd, encoding: 'utf8', shell: false });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error instanceof Error ? result.error.message : ''),
  };
}

function withoutFooter(html: string): string {
  return html.replace(/<footer class="imprint">[\s\S]*?<\/footer>/, '');
}

function canonicalPath(value: string): string {
  // Windows temp paths can be 8.3 short names while git reports long paths;
  // native realpath expands them. POSIX keeps the existing realpathSync path.
  return process.platform === 'win32' ? realpathSync.native(value) : realpathSync(value);
}

/**
 * After a command creates or replaces an active live publication, refresh the portfolio's
 * static price sheet when the sibling portfolio checkout is configured or present. The sheet is
 * changed only when the rendered snapshot differs (ignoring only the generated imprint/footer);
 * only that path is committed and pushed.
 *
 * The renderer is the combined two-market one; it requires per-market GPU_LEDGER_US_DATABASE_URL
 * and GPU_LEDGER_RU_DATABASE_URL. A missing or invalid URL fails before any sheet write so an
 * existing correct portfolio file is preserved.
 */
export async function syncPublishedPortfolioSheet(
  options: PublicSheetSyncOptions = {},
): Promise<PublicSheetSyncOutcome> {
  const env = options.env ?? process.env;
  const mode = options.mode ?? productionPublicSheetMode();

  const rawUrls: Record<MarketKey, string | null | undefined> = {} as Record<
    MarketKey,
    string | null | undefined
  >;
  for (const market of MARKETS) {
    rawUrls[market.key] =
      options.databaseUrls && market.key in options.databaseUrls
        ? options.databaseUrls[market.key]
        : env[market.databaseEnv];
  }
  const validated = validateMarketDatabaseUrls(rawUrls);
  if (!validated.ok) throw new PublicSheetDeliveryError(validated.code, validated.message);

  const configured = env.GPU_LEDGER_PORTFOLIO_SHEET?.trim();
  const sheet = configured
    ? path.resolve(configured)
    : path.resolve(process.cwd(), '../vasyapym.io/portfolio/shell/public/gpu-price-ledger/index.html');
  if (!existsSync(sheet)) return 'skipped';
  const sheetPath = canonicalPath(sheet);
  const rootResult = runGit(['rev-parse', '--show-toplevel'], path.dirname(sheetPath));
  if (!rootResult.ok) return 'skipped';
  const repoRootRaw = rootResult.stdout.trim();
  if (!repoRootRaw) return 'skipped';
  const repoRoot = canonicalPath(repoRootRaw);

  let artifact: PublicSheetArtifact;
  try {
    artifact = await renderCombinedSheet({
      databaseUrls: validated.urls,
      ...(options.selectedMarketKey !== undefined
        ? { selectedMarketKey: options.selectedMarketKey }
        : {}),
      includeManualOffers: mode.includeManualOffers === true,
      render: mode.render,
    });
  } catch (error) {
    if (error instanceof PublicSheetDeliveryError) throw error;
    throw new PublicSheetDeliveryError('RENDER_FAILED', 'combined public sheet rendering failed');
  }
  const { document, asOf, offers } = artifact;
  let current = '';
  try {
    current = await readFile(sheetPath, 'utf8');
  } catch {
    current = '';
  }
  if (withoutFooter(current) === withoutFooter(document)) return 'unchanged';

  await writeFile(sheetPath, document, 'utf8');
  const relative = path.relative(repoRoot, sheetPath).split(path.sep).join('/');
  if (!runGit(['add', '--', relative], repoRoot).ok) return 'failed';
  const commit = runGit(
    [
      'commit',
      '--only',
      '-m',
      `feat: update GPU price sheet from ledger (${asOf}, ${offers} offers)`,
      '--',
      relative,
    ],
    repoRoot,
  );
  if (!commit.ok) return 'failed';
  let push = runGit(['push', 'origin', 'main'], repoRoot);
  if (!push.ok) {
    const pull = runGit(['pull', '--ff-only', 'origin', 'main'], repoRoot);
    if (pull.ok) push = runGit(['push', 'origin', 'main'], repoRoot);
  }
  return push.ok ? 'updated' : 'failed';
}

export interface PostPublicationSyncInput {
  databaseUrls?: MarketDatabaseUrls;
  selectedMarketKey?: MarketKey;
  mode?: PublicSheetMode;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

/**
 * Run portfolio delivery after a committed ledger publication. A sync failure is reported only
 * as a delivery failure; it never throws into the publication command or changes its exit result.
 */
export async function syncPublishedPortfolioSheetAfterPublication(
  input: PostPublicationSyncInput,
): Promise<PublicSheetSyncOutcome> {
  const log = input.log ?? ((message: string) => console.error(message));
  try {
    const outcome = await syncPublishedPortfolioSheet({
      ...(input.databaseUrls !== undefined ? { databaseUrls: input.databaseUrls } : {}),
      ...(input.selectedMarketKey !== undefined
        ? { selectedMarketKey: input.selectedMarketKey }
        : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
    if (outcome === 'failed') log('Public price sheet sync failed');
    return outcome;
  } catch (error) {
    if (error instanceof PublicSheetDeliveryError) {
      log(`Public price sheet sync failed: ${error.message}`);
    } else {
      log('Public price sheet sync failed');
    }
    return 'failed';
  }
}

export { PublicSheetDeliveryError } from '../../src/public-page/combined-sheet.js';
