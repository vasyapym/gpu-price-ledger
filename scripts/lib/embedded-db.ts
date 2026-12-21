import EmbeddedPostgres from 'embedded-postgres';
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface DatabaseTarget {
  url: string;
  stop: () => Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate port'));
        return;
      }
      const port = address.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startDisposableEmbeddedPostgres(): Promise<DatabaseTarget> {
  const port = await freePort();
  const databaseDir = await mkdtemp(path.join(tmpdir(), 'gpu-price-ledger-pg-'));
  const isWindows = process.platform === 'win32';
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password: 'postgres',
    port,
    // On Windows, embedded-postgres's persistent:false stop deletes the data
    // directory directly and races with child-process file locks. Keep its
    // auto-delete off there and remove it ourselves after the tree exits.
    persistent: isWindows,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: (error) => {
      console.error('embedded-postgres:', error);
    },
  });
  await pg.initialise();
  await pg.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop: async () => {
      if (!isWindows) {
        try {
          await pg.stop();
        } finally {
          await rm(databaseDir, { recursive: true, force: true });
        }
        return;
      }
      try {
        const internal = pg as unknown as { process?: ChildProcess | undefined };
        const proc = internal.process;
        if (proc && proc.pid) {
          const exited = new Promise<void>((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) resolve();
            else proc.once('exit', () => resolve());
          });
          spawnSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
          await exited;
          proc.stdout?.destroy();
          proc.stderr?.destroy();
          proc.stdin?.destroy();
          internal.process = undefined;
        } else {
          await pg.stop();
        }
      } finally {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          try {
            await rm(databaseDir, { recursive: true, force: true });
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        if (lastError) throw lastError;
      }
    },
  };
}

/**
 * Fixture profile: always a disposable embedded PostgreSQL database.
 * Never reads DATABASE_URL and never returns an external connection.
 */
export async function createFixtureDatabase(): Promise<DatabaseTarget> {
  return startDisposableEmbeddedPostgres();
}

/**
 * Operational profile: requires an explicitly supplied external PostgreSQL connection string.
 * Never creates an embedded fallback.
 */
export function createOperationalDatabase(connectionString: string | undefined): DatabaseTarget {
  if (typeof connectionString !== 'string' || connectionString.trim().length === 0) {
    throw new Error('An explicit external PostgreSQL connection string is required for operational mode.');
  }
  const url = connectionString.trim();
  if (!/^postgres(?:ql)?:\/\//i.test(url)) {
    throw new Error('Operational connection string must be a postgres:// or postgresql:// URL.');
  }
  return {
    url,
    stop: async () => {},
  };
}
