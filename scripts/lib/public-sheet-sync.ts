import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderLivePublicSheet } from '../../src/public-page/live-export.js';
import {
  PublicSheetDeliveryError,
  renderCombinedSheet,
  type PublicSheetArtifact,
} from '../../src/public-page/combined-sheet.js';
import { validateDatabaseUrls } from '../../src/public-page/combined-projection.js';
import {
  productionPublicSheetMode,
  type PublicSheetMode,
} from '../../src/public-page/production-sheet.js';
import { resolveReviewedMarketKey } from '../../src/domain/reviewed-config.js';

export type PublicSheetSyncOutcome = 'updated' | 'unchanged' | 'skipped' | 'failed';

export interface PublicSheetSyncOptions {
  marketKey?: string;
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

async function renderArtifact(
  databaseUrl: string,
  marketKey: string,
  otherDatabaseUrl: string | undefined,
  mode: PublicSheetMode,
): Promise<PublicSheetArtifact> {
  try {
    if (mode.kind === 'combined') {
      return await renderCombinedSheet({
        selectedMarketKey: marketKey,
        databaseUrl,
        otherDatabaseUrl,
        render: mode.render,
      });
    }
    const rendered = await renderLivePublicSheet(databaseUrl, { marketKey });
    return { document: rendered.document, asOf: rendered.asOf, offers: rendered.offers };
  } catch (error) {
    if (error instanceof PublicSheetDeliveryError) throw error;
    if (mode.kind === 'combined') {
      throw new PublicSheetDeliveryError('RENDER_FAILED', 'combined public sheet rendering failed');
    }
    const message = error instanceof Error ? error.message : '';
    if (
      message.startsWith('page:public ') ||
      message === 'no active accepted live publication to export' ||
      message.startsWith('PUBLIC_SHEET_MARKET_UNSUPPORTED:')
    ) {
      throw new PublicSheetDeliveryError('RENDER_FAILED', message);
    }
    throw new PublicSheetDeliveryError('RENDER_FAILED', 'public price sheet rendering failed');
  }
}

/**
 * After a command creates or replaces an active live publication, refresh the portfolio's
 * static price sheet when the sibling portfolio checkout is configured or present. The sheet is
 * changed only when the rendered snapshot differs (ignoring only the generated imprint/footer);
 * only that path is committed and pushed.
 *
 * Production mode is the combined two-market renderer. Supplying a combined mode requires the
 * paired GPU_LEDGER_OTHER_DATABASE_URL; a missing or invalid counterpart fails before any sheet
 * write so an existing correct portfolio file is preserved. The explicit legacy-single mode
 * remains only for injected engineering tests.
 */
export async function syncPublishedPortfolioSheet(
  databaseUrl: string,
  options: PublicSheetSyncOptions = {},
): Promise<PublicSheetSyncOutcome> {
  const env = options.env ?? process.env;
  const marketKey = resolveReviewedMarketKey(options.marketKey ?? env.GPU_LEDGER_MARKET);
  const mode = options.mode ?? productionPublicSheetMode();

  let otherDatabaseUrl: string | undefined;
  if (mode.kind === 'combined') {
    const urls = validateDatabaseUrls(databaseUrl, env.GPU_LEDGER_OTHER_DATABASE_URL);
    if (!urls.ok) throw new PublicSheetDeliveryError(urls.code, urls.message);
    databaseUrl = urls.databaseUrl;
    otherDatabaseUrl = urls.otherDatabaseUrl;
  }

  const configured = env.GPU_LEDGER_PORTFOLIO_SHEET?.trim();
  const sheet = configured
    ? path.resolve(configured)
    : path.resolve(process.cwd(), '../vasyapym.io/portfolio/shell/public/gpu-price-ledger/index.html');
  if (!existsSync(sheet)) return 'skipped';
  const sheetPath = realpathSync(sheet);
  const rootResult = runGit(['rev-parse', '--show-toplevel'], path.dirname(sheetPath));
  if (!rootResult.ok) return 'skipped';
  const repoRootRaw = rootResult.stdout.trim();
  if (!repoRootRaw) return 'skipped';
  const repoRoot = realpathSync(repoRootRaw);

  const { document, asOf, offers } = await renderArtifact(databaseUrl, marketKey, otherDatabaseUrl, mode);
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
  databaseUrl: string;
  marketKey?: string;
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
    const outcome = await syncPublishedPortfolioSheet(input.databaseUrl, {
      ...(input.marketKey !== undefined ? { marketKey: input.marketKey } : {}),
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
