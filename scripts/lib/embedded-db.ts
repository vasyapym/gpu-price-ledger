import EmbeddedPostgres from 'embedded-postgres';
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
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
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
        await rm(databaseDir, { recursive: true, force: true });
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
