import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderLivePublicSheet } from '../../src/public-page/live-export.js';

export type PublicSheetSyncOutcome = 'updated' | 'unchanged' | 'skipped' | 'failed';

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

/**
 * After a command creates or replaces an active live publication, refresh the portfolio's
 * static price sheet when the sibling portfolio checkout is configured or present. The sheet
 * is changed only when the rendered snapshot differs; only that path is committed and pushed.
 */
export async function syncPublishedPortfolioSheet(databaseUrl: string): Promise<PublicSheetSyncOutcome> {
  const configured = process.env.GPU_LEDGER_PORTFOLIO_SHEET?.trim();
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

  const { document, asOf, offers } = await renderLivePublicSheet(databaseUrl);
  let current = '';
  try {
    current = await readFile(sheetPath, 'utf8');
  } catch {
    current = '';
  }
  const withoutFooter = (html: string): string =>
    html.replace(/<footer class="imprint">[\s\S]*?<\/footer>/, '');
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
