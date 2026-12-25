import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { withHostLock } from './lib/host-lock.ts';

const [command, ...args] = process.argv.slice(2);

function exitForSignal(signal: NodeJS.Signals): number {
  const number = constants.signals[signal];
  return typeof number === 'number' ? 128 + number : 1;
}

async function main(): Promise<void> {
  if (!command) {
    console.log(
      JSON.stringify(
        { status: 'error', code: 'INVALID_USAGE', message: 'usage: host-lock <command> [args]' },
        null,
        2,
      ),
    );
    process.exitCode = 4;
    return;
  }
  const locked = await withHostLock(
    () =>
      new Promise<number>((resolve) => {
        const child = spawn(command, args, { stdio: 'inherit' });
        let settled = false;
        const onSigint = () => {
          if (!child.killed) child.kill('SIGINT');
        };
        const onSigterm = () => {
          if (!child.killed) child.kill('SIGTERM');
        };
        const cleanup = () => {
          process.off('SIGINT', onSigint);
          process.off('SIGTERM', onSigterm);
        };
        const finish = (code: number) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(code);
        };
        process.on('SIGINT', onSigint);
        process.on('SIGTERM', onSigterm);
        child.once('error', () => finish(127));
        child.once('close', (code, signal) => {
          if (code !== null) finish(code);
          else if (signal) finish(exitForSignal(signal));
          else finish(1);
        });
      }),
  );
  if (locked.busy) {
    console.log(JSON.stringify({ status: 'busy', scope: 'host' }, null, 2));
    process.exitCode = 3;
    return;
  }
  process.exitCode = locked.value;
}

await main();
