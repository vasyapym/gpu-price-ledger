import { sql } from 'kysely';
import type { Db } from '../db.js';
import type { Executor } from './executor.js';

export interface ReadSnapshotOptions {
  statementTimeoutMs?: number;
}

/**
 * Bounded, read-only REPEATABLE READ transaction on one pooled connection.
 * SET TRANSACTION must run before any data query; the local timeout is transaction-scoped.
 */
export async function withReadSnapshot<T>(
  db: Db,
  read: (tx: Executor) => Promise<T>,
  options: ReadSnapshotOptions = {},
): Promise<T> {
  const timeout = Math.max(1, Math.min(30_000, Math.trunc(options.statementTimeoutMs ?? 5000)));
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (tx) => {
      await sql`set transaction read only`.execute(tx);
      await sql`select set_config('statement_timeout', ${String(timeout)}, true)`.execute(tx);
      return read(tx);
    });
}
