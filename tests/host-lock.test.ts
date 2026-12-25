import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withHostLock } from '../scripts/lib/host-lock.ts';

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

function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...extra,
  };
}

test('a second host lock holder on the same port is busy and releases after exit', async () => {
  const port = await reservePort();
  const nested = await withLockPort(port, () =>
    withHostLock(async () => withHostLock(async () => 'inner')),
  );
  assert.equal(nested.busy, false);
  if (!nested.busy) {
    assert.equal(nested.value.busy, true);
  }
  const reacquired = await withLockPort(port, () => withHostLock(async () => 'free'));
  assert.equal(reacquired.busy, false);
  if (!reacquired.busy) assert.equal(reacquired.value, 'free');
});

test('SIGKILL of the host lock holder frees the port for the next holder', async () => {
  const port = await reservePort();
  const libUrl = pathToFileURL(path.resolve('scripts/lib/host-lock.ts')).href;
  const code = `
import { withHostLock } from ${JSON.stringify(libUrl)};
const held = await withHostLock(async () => {
  process.stdout.write('holding\\n');
  await new Promise(() => {});
});
if (held.busy) process.exit(9);
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: path.resolve('.'),
    env: childEnv({ GPU_LEDGER_HOST_LOCK_PORT: String(port) }),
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
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`holder did not become ready: ${stdout} ${stderr}`));
      }, 10_000);
      const onData = () => {
        if (stdout.includes('holding')) {
          clearTimeout(timer);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (exitCode) => {
        clearTimeout(timer);
        reject(new Error(`holder exited before holding (${String(exitCode)}): ${stderr}`));
      });
    });
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', () => resolve());
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  const acquired = await withLockPort(port, () => withHostLock(async () => 'free'));
  assert.equal(acquired.busy, false);
  if (!acquired.busy) assert.equal(acquired.value, 'free');
});

test('host-lock CLI runs under plain node, passes the child exit code and returns 3 when busy', async () => {
  const port = await reservePort();
  const env = childEnv({ GPU_LEDGER_HOST_LOCK_PORT: String(port) });
  const ok = spawnSync(
    process.execPath,
    ['scripts/host-lock.ts', process.execPath, '-e', 'process.exit(0)'],
    { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const failed = spawnSync(
    process.execPath,
    ['scripts/host-lock.ts', process.execPath, '-e', 'process.exit(7)'],
    { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
  );
  assert.equal(failed.status, 7, failed.stderr);

  const busy = await withLockPort(port, () =>
    withHostLock(async () => {
      const held = spawnSync(
        process.execPath,
        ['scripts/host-lock.ts', process.execPath, '-e', 'process.exit(0)'],
        { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
      );
      return held;
    }),
  );
  assert.equal(busy.busy, false);
  if (!busy.busy) {
    assert.equal(busy.value.status, 3, busy.value.stderr);
    assert.deepEqual(JSON.parse(busy.value.stdout), { status: 'busy', scope: 'host' });
  }
});

test('with the host lock held approve exits 3 while status and disable do not report host busy', async () => {
  const port = await reservePort();
  const result = await withLockPort(port, () =>
    withHostLock(async () => {
      const env = childEnv({ GPU_LEDGER_HOST_LOCK_PORT: String(port) });
      const approve = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/daily.ts',
          'approve',
          '--interpretation-id',
          '1',
          '--digest',
          'a'.repeat(64),
          '--actor',
          'test',
          '--reason',
          'test',
        ],
        { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
      );
      const status = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/daily.ts', 'status'],
        { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
      );
      const disable = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/daily.ts',
          'disable',
          '--source',
          'regard',
          '--actor',
          'test',
          '--reason',
          'test',
        ],
        { cwd: path.resolve('.'), env, encoding: 'utf8', shell: false },
      );
      return { approve, status, disable };
    }),
  );
  assert.equal(result.busy, false);
  if (result.busy) return;
  const { approve, status, disable } = result.value;
  assert.equal(approve.status, 3, approve.stderr);
  assert.deepEqual(JSON.parse(approve.stdout), { status: 'busy', scope: 'host' });
  for (const [label, outcome] of [
    ['status', status],
    ['disable', disable],
  ] as const) {
    assert.notEqual(outcome.status, 3, `${label} must not report host busy: ${outcome.stdout}`);
    const body = JSON.parse(outcome.stdout) as {
      status?: string;
      scope?: string;
      code?: string;
    };
    assert.equal(body.status, 'error', label);
    assert.notEqual(body.scope, 'host', label);
    assert.equal(body.code, 'ENV_REQUIRED', label);
  }
});
