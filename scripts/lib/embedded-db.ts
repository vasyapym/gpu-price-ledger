import EmbeddedPostgres from 'embedded-postgres';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface LocalDb {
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

export async function startEmbeddedPostgres(options: { databaseDir?: string; persistent?: boolean } = {}): Promise<LocalDb> {
  const port = await freePort();
  const persistent = options.persistent ?? false;
  const databaseDir = options.databaseDir ?? (await mkdtemp(path.join(tmpdir(), 'gpu-price-ledger-pg-')));
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent,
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
      try {
        await pg.stop();
      } finally {
        if (!persistent) await rm(databaseDir, { recursive: true, force: true });
      }
    },
  };
}

/** Use an external DATABASE_URL when provided; otherwise start a disposable embedded PostgreSQL. */
export async function ensureLocalDb(): Promise<LocalDb> {
  const external = process.env.DATABASE_URL;
  if (external && external.trim().length > 0) {
    return { url: external, stop: async () => {} };
  }
  return startEmbeddedPostgres();
}
