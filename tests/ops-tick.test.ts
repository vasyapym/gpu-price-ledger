import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { withHostLock } from '../scripts/lib/host-lock.ts';

const git = process.platform === 'darwin' && existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';

function gitRun(cwd: string, args: string[]): string {
  const result = spawnSync(git, args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
  return result.stdout.trim();
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate port'));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function withLockPort<T>(port: number, body: () => Promise<T>): Promise<T> {
  const previous = process.env.GPU_LEDGER_HOST_LOCK_PORT;
  process.env.GPU_LEDGER_HOST_LOCK_PORT = String(port);
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.GPU_LEDGER_HOST_LOCK_PORT;
    else process.env.GPU_LEDGER_HOST_LOCK_PORT = previous;
  }
}

interface TickResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface OpsFixture {
  parent: string;
  codeRepo: string;
  portfolioRepo: string;
  codeRemote: string;
  portfolioRemote: string;
  codeUpstream: string;
  portfolioUpstream: string;
  envFile: string;
  binDir: string;
  stubLog: string;
  runTick(extra?: Record<string, string>, args?: string[]): TickResult;
  logLines(): Promise<string[]>;
  cleanup(): Promise<void>;
}

async function createOpsFixture(): Promise<OpsFixture> {
  const parent = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-ops-tick-'));
  try {
    const remotes = path.join(parent, 'remotes');
    await mkdir(remotes, { recursive: true });
    const codeRemote = path.join(remotes, 'code.git');
    const portfolioRemote = path.join(remotes, 'portfolio.git');
    gitRun(remotes, ['init', '--bare', codeRemote]);
    gitRun(remotes, ['init', '--bare', portfolioRemote]);
    gitRun(codeRemote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    gitRun(portfolioRemote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    const codeRepo = path.join(parent, 'gpu-price-ledger');
    await mkdir(codeRepo, { recursive: true });
    gitRun(codeRepo, ['init', '-b', 'main']);
    gitRun(codeRepo, ['config', 'user.email', 'test@example.invalid']);
    gitRun(codeRepo, ['config', 'user.name', 'Ops Test']);
    await writeFile(path.join(codeRepo, '.gitignore'), 'node_modules/\n', 'utf8');
    await writeFile(path.join(codeRepo, 'package-lock.json'), '{"lockfileVersion":1}\n', 'utf8');
    await mkdir(path.join(codeRepo, 'ops'), { recursive: true });
    await mkdir(path.join(codeRepo, 'scripts', 'lib'), { recursive: true });
    await copyFile(path.resolve('ops/tick.sh'), path.join(codeRepo, 'ops/tick.sh'));
    await chmod(path.join(codeRepo, 'ops/tick.sh'), 0o755);
    await copyFile(path.resolve('scripts/host-lock.ts'), path.join(codeRepo, 'scripts/host-lock.ts'));
    await copyFile(path.resolve('scripts/lib/host-lock.ts'), path.join(codeRepo, 'scripts/lib/host-lock.ts'));
    gitRun(codeRepo, ['add', '-A']);
    gitRun(codeRepo, ['commit', '-m', 'initial code']);
    gitRun(codeRepo, ['remote', 'add', 'origin', codeRemote]);
    gitRun(codeRepo, ['push', '-u', 'origin', 'main']);

    const portfolioRepo = path.join(parent, 'vasyapym.io');
    await mkdir(path.join(portfolioRepo, 'portfolio', 'shell', 'public', 'gpu-price-ledger'), {
      recursive: true,
    });
    gitRun(portfolioRepo, ['init', '-b', 'main']);
    gitRun(portfolioRepo, ['config', 'user.email', 'test@example.invalid']);
    gitRun(portfolioRepo, ['config', 'user.name', 'Ops Test']);
    await writeFile(path.join(portfolioRepo, 'README.md'), 'portfolio initial\n', 'utf8');
    await writeFile(
      path.join(portfolioRepo, 'portfolio/shell/public/gpu-price-ledger/index.html'),
      '<!doctype html><html><body>sheet</body></html>\n',
      'utf8',
    );
    gitRun(portfolioRepo, ['add', '-A']);
    gitRun(portfolioRepo, ['commit', '-m', 'initial portfolio']);
    gitRun(portfolioRepo, ['remote', 'add', 'origin', portfolioRemote]);
    gitRun(portfolioRepo, ['push', '-u', 'origin', 'main']);

    const codeUpstream = path.join(parent, 'upstream-code');
    gitRun(parent, ['clone', codeRemote, codeUpstream]);
    gitRun(codeUpstream, ['config', 'user.email', 'test@example.invalid']);
    gitRun(codeUpstream, ['config', 'user.name', 'Ops Test']);
    const portfolioUpstream = path.join(parent, 'upstream-portfolio');
    gitRun(parent, ['clone', portfolioRemote, portfolioUpstream]);
    gitRun(portfolioUpstream, ['config', 'user.email', 'test@example.invalid']);
    gitRun(portfolioUpstream, ['config', 'user.name', 'Ops Test']);

    const privateDir = path.join(parent, 'private');
    await mkdir(privateDir, { recursive: true });
    const envFile = path.join(privateDir, 'worker.env');
    await writeFile(envFile, "GPU_LEDGER_TEST_MARKER='present'\n", 'utf8');

    const binDir = path.join(parent, 'bin');
    await mkdir(binDir, { recursive: true });
    const stubLog = path.join(parent, 'stub.log');
    await writeFile(stubLog, '', 'utf8');
    await writeFile(
      path.join(binDir, 'node'),
      `#!/bin/sh
case "$*" in
  *scripts/host-lock.ts*) exec "$REAL_NODE" "$@" ;;
esac
printf 'daily %s\\n' "$*" >> "$STUB_LOG"
exit "\${STUB_DAILY_EXIT:-0}"
`,
      'utf8',
    );
    await writeFile(
      path.join(binDir, 'npm'),
      `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$STUB_LOG"
mkdir -p node_modules
exit 0
`,
      'utf8',
    );
    await chmod(path.join(binDir, 'node'), 0o755);
    await chmod(path.join(binDir, 'npm'), 0o755);

    const env = (extra: Record<string, string> = {}): Record<string, string> => ({
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      REAL_NODE: process.execPath,
      STUB_LOG: stubLog,
      GPU_LEDGER_HOST_LOCK_PORT: '0',
      ...extra,
    });
    const runTick = (extra: Record<string, string> = {}, args: string[] = []): TickResult => {
      const result = spawnSync(
        '/bin/sh',
        [path.join(codeRepo, 'ops', 'tick.sh'), envFile, ...args],
        { cwd: parent, env: env(extra), encoding: 'utf8', shell: false },
      );
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    };
    const logLines = async (): Promise<string[]> => {
      const text = await readFile(stubLog, 'utf8');
      return text.split('\n').filter((line) => line.length > 0);
    };
    return {
      parent,
      codeRepo,
      portfolioRepo,
      codeRemote,
      portfolioRemote,
      codeUpstream,
      portfolioUpstream,
      envFile,
      binDir,
      stubLog,
      runTick,
      logLines,
      async cleanup() {
        await rm(parent, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  }
}

test('tick.sh forwards both clones including a changed tick.sh and installs once per lockfile', async () => {
  const fx = await createOpsFixture();
  try {
    const changedTick = `${await readFile(path.join(fx.codeUpstream, 'ops/tick.sh'), 'utf8')}# changed upstream\n`;
    await writeFile(path.join(fx.codeUpstream, 'ops/tick.sh'), changedTick, 'utf8');
    gitRun(fx.codeUpstream, ['add', 'ops/tick.sh']);
    gitRun(fx.codeUpstream, ['commit', '-m', 'change tick.sh upstream']);
    gitRun(fx.codeUpstream, ['push', 'origin', 'main']);
    await writeFile(path.join(fx.portfolioUpstream, 'README.md'), 'portfolio upstream\n', 'utf8');
    gitRun(fx.portfolioUpstream, ['add', 'README.md']);
    gitRun(fx.portfolioUpstream, ['commit', '-m', 'update portfolio upstream']);
    gitRun(fx.portfolioUpstream, ['push', 'origin', 'main']);

    const first = fx.runTick();
    assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`);
    assert.match(first.stdout, /tick start/);
    assert.match(first.stdout, /tick exit=0 head=[0-9a-f]+/);
    assert.equal(await readFile(path.join(fx.codeRepo, 'ops/tick.sh'), 'utf8'), changedTick);
    assert.equal(
      gitRun(fx.codeRepo, ['rev-parse', 'HEAD']),
      gitRun(fx.codeUpstream, ['rev-parse', 'HEAD']),
    );
    assert.equal(
      gitRun(fx.portfolioRepo, ['rev-parse', 'HEAD']),
      gitRun(fx.portfolioUpstream, ['rev-parse', 'HEAD']),
    );
    const linesAfterFirst = await fx.logLines();
    assert.equal(linesAfterFirst.filter((line) => line.startsWith('npm ')).length, 1);
    assert.equal(linesAfterFirst.filter((line) => line.startsWith('daily ')).length, 1);

    const second = fx.runTick();
    assert.equal(second.status, 0, `${second.stderr}\n${second.stdout}`);
    const linesAfterSecond = await fx.logLines();
    assert.equal(linesAfterSecond.filter((line) => line.startsWith('npm ')).length, 1);
    assert.equal(linesAfterSecond.filter((line) => line.startsWith('daily ')).length, 2);

    await writeFile(
      path.join(fx.codeUpstream, 'package-lock.json'),
      '{"lockfileVersion":1,"changed":true}\n',
      'utf8',
    );
    gitRun(fx.codeUpstream, ['add', 'package-lock.json']);
    gitRun(fx.codeUpstream, ['commit', '-m', 'bump lockfile']);
    gitRun(fx.codeUpstream, ['push', 'origin', 'main']);

    const third = fx.runTick();
    assert.equal(third.status, 0, `${third.stderr}\n${third.stdout}`);
    const linesAfterThird = await fx.logLines();
    assert.equal(linesAfterThird.filter((line) => line.startsWith('npm ')).length, 2);
    assert.equal(linesAfterThird.filter((line) => line.startsWith('daily ')).length, 3);
    assert.equal(
      await readFile(path.join(fx.codeRepo, 'node_modules/.tick-lock'), 'utf8'),
      await readFile(path.join(fx.codeRepo, 'package-lock.json'), 'utf8'),
    );
  } finally {
    await fx.cleanup();
  }
});

test('tick.sh refuses edited or unpushed code with exit 75 without a tick', async () => {
  const fx = await createOpsFixture();
  try {
    const tickPath = path.join(fx.codeRepo, 'ops/tick.sh');
    await writeFile(tickPath, `${await readFile(tickPath, 'utf8')}# local dirty edit\n`, 'utf8');
    const dirty = fx.runTick();
    assert.equal(dirty.status, 75, `${dirty.stderr}\n${dirty.stdout}`);
    assert.match(dirty.stdout, /refused: code clone edited, unpushed, diverged or unreachable/);
    assert.equal((await fx.logLines()).filter((line) => line.startsWith('daily ')).length, 0);
    assert.equal((await fx.logLines()).filter((line) => line.startsWith('npm ')).length, 0);

    gitRun(fx.codeRepo, ['checkout', '--', 'ops/tick.sh']);
    await writeFile(path.join(fx.codeRepo, 'notes.txt'), 'local unpushed commit\n', 'utf8');
    gitRun(fx.codeRepo, ['add', 'notes.txt']);
    gitRun(fx.codeRepo, ['commit', '-m', 'local unpushed commit']);
    const unpushed = fx.runTick();
    assert.equal(unpushed.status, 75, `${unpushed.stderr}\n${unpushed.stdout}`);
    assert.match(unpushed.stdout, /refused: code clone edited, unpushed, diverged or unreachable/);
    assert.equal((await fx.logLines()).filter((line) => line.startsWith('daily ')).length, 0);
    assert.equal((await fx.logLines()).filter((line) => line.startsWith('npm ')).length, 0);
  } finally {
    await fx.cleanup();
  }
});

test('a diverged portfolio clone still ticks with a warning', async () => {
  const fx = await createOpsFixture();
  try {
    await writeFile(path.join(fx.portfolioRepo, 'local.txt'), 'local portfolio commit\n', 'utf8');
    gitRun(fx.portfolioRepo, ['add', 'local.txt']);
    gitRun(fx.portfolioRepo, ['commit', '-m', 'local portfolio commit']);
    const localHead = gitRun(fx.portfolioRepo, ['rev-parse', 'HEAD']);
    await writeFile(path.join(fx.portfolioUpstream, 'README.md'), 'diverged remote\n', 'utf8');
    gitRun(fx.portfolioUpstream, ['add', 'README.md']);
    gitRun(fx.portfolioUpstream, ['commit', '-m', 'diverged remote portfolio']);
    gitRun(fx.portfolioUpstream, ['push', 'origin', 'main']);
    const remoteHead = gitRun(fx.portfolioUpstream, ['rev-parse', 'HEAD']);
    assert.notEqual(localHead, remoteHead);

    const result = fx.runTick();
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /portfolio clone not forwarded; the sheet may be late/);
    assert.equal((await fx.logLines()).filter((line) => line.startsWith('daily ')).length, 1);
    assert.equal(gitRun(fx.portfolioRepo, ['rev-parse', 'HEAD']), localHead);
    assert.ok(existsSync(path.join(fx.portfolioRepo, 'local.txt')));
  } finally {
    await fx.cleanup();
  }
});

test('tick.sh passes through host-busy and daily tick exit codes', async () => {
  const fx = await createOpsFixture();
  try {
    const port = await reservePort();
    const locked = await withLockPort(port, () =>
      withHostLock(async () => fx.runTick({ GPU_LEDGER_HOST_LOCK_PORT: String(port) })),
    );
    assert.equal(locked.busy, false);
    if (locked.busy) return;
    const busyResult = locked.value;
    assert.equal(busyResult.status, 3, `${busyResult.stderr}\n${busyResult.stdout}`);
    assert.match(busyResult.stdout, /"status": "busy"/);
    assert.match(busyResult.stdout, /"scope": "host"/);
    assert.match(busyResult.stdout, /tick exit=3/);
    const afterBusy = await fx.logLines();
    assert.equal(afterBusy.filter((line) => line.startsWith('daily ')).length, 0);
    assert.equal(afterBusy.filter((line) => line.startsWith('npm ')).length, 0);

    const tickFailure = fx.runTick({ STUB_DAILY_EXIT: '4' });
    assert.equal(tickFailure.status, 4, `${tickFailure.stderr}\n${tickFailure.stdout}`);
    assert.match(tickFailure.stdout, /tick exit=4/);
    const afterTick = await fx.logLines();
    assert.equal(afterTick.filter((line) => line.startsWith('daily ')).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test('tick.plist has the expected keys and placeholders and no credentials', async () => {
  const plist = await readFile(path.resolve('ops/tick.plist'), 'utf8');
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(
    plist,
    /<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">/,
  );
  assert.match(plist, /<plist version="1\.0">/);
  const stringFor = (key: string): string => {
    const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist);
    assert.ok(match, `missing string key ${key}`);
    return match[1]!;
  };
  assert.equal(stringFor('Label'), 'local.gpu-price-ledger.tick');
  assert.equal(stringFor('WorkingDirectory'), '__RUNNER__/gpu-price-ledger');
  assert.equal(stringFor('StandardOutPath'), '__PRIVATE__/log/tick.log');
  assert.equal(stringFor('StandardErrorPath'), '__PRIVATE__/log/tick.log');

  const programBlock = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1];
  assert.ok(programBlock, 'missing ProgramArguments');
  assert.deepEqual(
    [...programBlock.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]),
    ['/bin/sh', '__RUNNER__/gpu-price-ledger/ops/tick.sh', '__PRIVATE__/worker.env'],
  );
  const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
  assert.ok(envBlock, 'missing EnvironmentVariables');
  assert.deepEqual(
    [...envBlock.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => match[1]),
    ['PATH'],
  );
  assert.match(envBlock, /<string>__NODE_BIN__:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/);
  assert.ok(!plist.includes('<key>RunAtLoad</key>'));
  const calendarBlock = /<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
  assert.ok(calendarBlock, 'missing StartCalendarInterval');
  assert.deepEqual(
    [...calendarBlock.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => match[1]),
    ['Hour', 'Minute'],
  );
  assert.match(calendarBlock, /<key>Hour<\/key>\s*<integer>13<\/integer>/);
  assert.match(calendarBlock, /<integer>5<\/integer>/);
  assert.ok(!plist.includes('KeepAlive'));
  const placeholders = new Set([...plist.matchAll(/__[A-Z_]+__/g)].map((match) => match[0]));
  assert.deepEqual([...placeholders].sort(), ['__NODE_BIN__', '__PRIVATE__', '__RUNNER__']);
  for (const banned of [
    'postgres://',
    'postgresql://',
    'DATABASE_URL',
    'GPU_LEDGER_',
    'PASSWORD',
    'SECRET',
    'TOKEN',
  ]) {
    assert.ok(!plist.includes(banned), `plist must not contain ${banned}`);
  }
});
