import { performance } from 'node:perf_hooks';
import { Kysely, PostgresDialect, sql, type Transaction, isAbortedTransactionError } from 'kysely';
import pg from 'pg';
import type { Database, Db } from '../db.js';
import { getLedgerIdentity, type LedgerProfile } from './profile-guard.js';

export const WRITER_LOCK_KEY = { classId: 1196444748, objId: 5 } as const;
export const WRITER_LOCK_SQL_FRAGMENT = 'pg_try_advisory_lock(1196444748::int, 5::int)';
export const CLOCK_SKEW_TOLERANCE_MS = 5000;
export const MAX_CLOCK_RTT_MS = 2000;
export const WRITER_STARTUP_STATEMENT_TIMEOUT_MS = 10_000;
export const WRITER_QUERY_TIMEOUT_MS = 15_000;
export const WRITER_DISPOSE_TIMEOUT_MS = 1_000;
export const COLD_START_CONNECT_ATTEMPTS = 3;
export const COLD_START_RETRY_DELAYS_MS = [1_000, 3_000] as const;

export type SessionErrorKind = 'owner_lost' | 'commit_unknown';

export class SessionError extends Error {
  readonly kind: SessionErrorKind;
  readonly causeValue: unknown;
  constructor(kind: SessionErrorKind, message: string, causeValue?: unknown) {
    super(message);
    this.name = 'SessionError';
    this.kind = kind;
    this.causeValue = causeValue;
  }
}

export class ClockSkewError extends Error {
  readonly reasonCode = 'CLOCK_SKEW';
  constructor(message: string) {
    super(message);
    this.name = 'ClockSkewError';
  }
}

export interface WriterTransactionOptions {
  isolationLevel?: 'repeatable read';
  readOnly?: boolean;
}

export interface WriterSession {
  readonly db: Db;
  readonly backendPid: number;
  readonly signal: AbortSignal;
  readonly ledgerId: string;
  assertOwned(): Promise<void>;
  transaction<T>(
    body: (trx: Transaction<Database>) => Promise<T>,
    options?: WriterTransactionOptions,
  ): Promise<T>;
  now(): Promise<Date>;
}

export type WriterSessionEvent =
  | { kind: 'connecting' }
  | { kind: 'connect_retry'; attempt: number; attempts: number }
  | { kind: 'checking_ledger' }
  | { kind: 'finishing' };

export interface WriterSessionOptions {
  requireSchema?: boolean;
  expectedProfile?: LedgerProfile;
  expectedProvisionDigest?: string;
  verifyClock?: boolean;
  applicationName?: string;
  connectTimeoutMs?: number;
  /** Bounded pre-session cold-start connection retry for live collect/retry only. */
  coldStartRetry?: boolean;
  /** Client-side deadline for ordinary writer SQL; null opts out for long maintenance. */
  queryTimeoutMs?: number | null;
  /** Optional phase boundary notices; presentation belongs to the CLI. */
  onEvent?: (event: WriterSessionEvent) => void;
  /** Optional client factory seam for tests. */
  createClient?: (config: pg.ClientConfig) => ConnectablePgClient;
}

export interface ConnectablePgClient {
  connect(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  end(): Promise<void>;
}

export interface ConnectWriterClientOptions {
  attempts?: number;
  delaysMs?: readonly number[];
  connectTimeoutMs?: number;
  createClient?: (config: pg.ClientConfig) => ConnectablePgClient;
  wait?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, attempts: number) => void;
}

function forceDestroyClientSocket(client: unknown): void {
  const stream = (
    client as { connection?: { stream?: { destroy?: () => void; destroyed?: boolean } } } | null | undefined
  )?.connection?.stream;
  if (stream && typeof stream.destroy === 'function' && stream.destroyed !== true) {
    try {
      stream.destroy();
    } catch {
      // The local socket may already be closed.
    }
  }
}

/**
 * Close a client once with a finite bound. If graceful end does not settle, destroy the
 * driver's local socket so a failed transport cannot keep the process alive. No server-side
 * termination or remote lock-release guarantee is implied.
 */
export async function closeClientBounded(
  client: Pick<ConnectablePgClient, 'end'>,
  timeoutMs: number = WRITER_DISPOSE_TIMEOUT_MS,
): Promise<void> {
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const ended = Promise.resolve()
    .then(() => client.end())
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (!settled) forceDestroyClientSocket(client);
      resolve();
    }, Math.max(1, Math.trunc(timeoutMs)));
  });
  try {
    await Promise.race([ended, bound]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
}

export function effectiveStartupStatementTimeoutMs(existingTimeoutMs: number): number {
  if (Number.isFinite(existingTimeoutMs) && existingTimeoutMs > 0) {
    return Math.min(Math.trunc(existingTimeoutMs), WRITER_STARTUP_STATEMENT_TIMEOUT_MS);
  }
  return WRITER_STARTUP_STATEMENT_TIMEOUT_MS;
}

const TRANSIENT_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  '57P03',
]);

/**
 * Affirmative whitelist of pre-session connection failures. Authentication, TLS validation,
 * malformed config, bad hostnames (ENOTFOUND) and pooler refusals are never retried.
 */
export function isTransientConnectFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT_CONNECT_CODES.has(code)) return true;
  const message = (error as { message?: unknown }).message;
  // pg's connectionTimeoutMillis destroys the socket with this exact Error shape.
  return typeof message === 'string' && message === 'timeout expired';
}

function attachConnectAttempt(error: unknown, attempts: number): void {
  if (error && typeof error === 'object') {
    try {
      (error as { writerConnectAttempts?: number }).writerConnectAttempts = attempts;
    } catch {
      // Frozen error objects keep their original shape; attempt count is still returned on success.
    }
  }
}

function defaultColdStartWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function connectWriterClient<T extends ConnectablePgClient = pg.Client>(
  connectionString: string,
  options: ConnectWriterClientOptions = {},
): Promise<{ client: T; attempts: number }> {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? 1));
  const delays = options.delaysMs ?? [];
  const connectTimeoutMs = Math.max(100, Math.trunc(options.connectTimeoutMs ?? 10_000));
  const wait = options.wait ?? defaultColdStartWait;
  const createClient =
    options.createClient ??
    ((config: pg.ClientConfig) => new pg.Client(config) as unknown as ConnectablePgClient);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let client: ConnectablePgClient | null = null;
    try {
      client = createClient({
        connectionString,
        connectionTimeoutMillis: connectTimeoutMs,
      });
      // Avoid unhandled 'error' events on a failed connection attempt; ownership listeners are
      // attached only after connect succeeds.
      client.on('error', () => {});
      await client.connect();
      return { client: client as T, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (client) {
        await closeClientBounded(client, WRITER_DISPOSE_TIMEOUT_MS);
      }
      if (!isTransientConnectFailure(error) || attempt >= attempts) {
        attachConnectAttempt(error, attempt);
        throw error;
      }
      options.onRetry?.(attempt + 1, attempts);
      const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
      await wait(delay);
    }
  }
  attachConnectAttempt(lastError, attempts);
  throw lastError;
}

export type WriterSessionResult<T> =
  | { busy: true; pid: number }
  | { busy: false; ledgerId: string; value: T };

function isKnownCommitRejection(error: unknown): boolean {
  // EPIPE also looks like a SQLSTATE; only a server response can establish rejection.
  if (!(error instanceof pg.DatabaseError) || !hasSqlState(error)) return false;
  if (error.code === '40003') return false; // statement_completion_unknown
  return error.code === '57014' || !isLostSqlState(error);
}

function hasSqlState(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);
}

function isLostSqlState(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return false;
  return (
    code.startsWith('08') ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === '57014'
  );
}

export async function runWithWriterSession<T>(
  connectionString: string,
  options: WriterSessionOptions,
  body: (session: WriterSession) => Promise<T>,
): Promise<WriterSessionResult<T>> {
  if (/[-.]pooler(?:\b|\.)/i.test(new URL(connectionString).hostname)) {
    throw new Error('WRITER_SESSION_REQUIRED: direct PostgreSQL session required; transaction pooler endpoints are refused.');
  }

  options.onEvent?.({ kind: 'connecting' });
  const coldStart = options.coldStartRetry === true;
  const connected = await connectWriterClient<pg.Client>(connectionString, {
    attempts: coldStart ? COLD_START_CONNECT_ATTEMPTS : 1,
    delaysMs: coldStart ? COLD_START_RETRY_DELAYS_MS : [],
    connectTimeoutMs: options.connectTimeoutMs ?? 10000,
    ...(options.createClient ? { createClient: options.createClient } : {}),
    onRetry: (attempt, attempts) =>
      options.onEvent?.({ kind: 'connect_retry', attempt, attempts }),
  });
  const client = connected.client;
  const abortController = new AbortController();
  const queryTimeoutMs =
    options.queryTimeoutMs === null
      ? null
      : Math.max(1, Math.trunc(options.queryTimeoutMs ?? WRITER_QUERY_TIMEOUT_MS));
  let lost = false;
  let disposal: Promise<void> | null = null;
  let commitRejection: unknown = undefined;

  const disposeTransport = (): Promise<void> => {
    disposal ??= closeClientBounded(client, WRITER_DISPOSE_TIMEOUT_MS);
    return disposal;
  };

  const latchLost = (): void => {
    if (lost) return;
    lost = true;
    if (!abortController.signal.aborted) {
      abortController.abort(new Error('SESSION_LOST'));
    }
    void disposeTransport();
  };
  client.on('error', () => latchLost());
  client.on('end', () => latchLost());

  const isCommitStatement = (text: string): boolean => text.trim().toLowerCase() === 'commit';

  const queryWithDeadline = <R extends pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<R>> =>
    new Promise<pg.QueryResult<R>>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        finish();
      };
      let pending: Promise<pg.QueryResult<R>>;
      try {
        pending = Promise.resolve(client.query<R>(text, params));
      } catch (error) {
        reject(error);
        return;
      }
      if (queryTimeoutMs !== null) {
        timer = setTimeout(() => {
          timer = undefined;
          const timeoutError = new Error('PostgreSQL writer query exceeded client deadline');
          latchLost();
          settle(() => reject(timeoutError));
          void disposeTransport();
        }, queryTimeoutMs);
      }
      pending.then(
        (result) => settle(() => resolve(result)),
        (error) => settle(() => reject(error)),
      );
    });

  const runQuery = async <R extends pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<R>> => {
    if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost');
    try {
      return await queryWithDeadline<R>(text, params);
    } catch (error) {
      if (isCommitStatement(text) && isKnownCommitRejection(error)) {
        commitRejection = error;
      }
      throw error;
    }
  };

  const queryFacade = {
    query: (text: string, parameters?: ReadonlyArray<unknown>) =>
      runQuery(text, parameters as unknown[] | undefined),
    release: (_destroy?: boolean) => {},
  };
  // Exactly-one-client structural pool adapter: connect always returns the same client facade,
  // end is a no-op, and no reconnect/new client can ever be created.
  const poolAdapter = {
    connect: async () => queryFacade,
    end: async () => {},
    options: {},
  };
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: poolAdapter as never }),
  });

  let acquired = false;
  let healthy = true;
  let normalFinish = false;
  let backendPid = 0;

  const rawQuery = async <R extends pg.QueryResultRow>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>> => {
    if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost');
    try {
      return await runQuery<R>(text, params);
    } catch (error) {
      if (lost || isLostSqlState(error)) {
        latchLost();
        throw new SessionError('owner_lost', 'PostgreSQL session was lost during query', error);
      }
      throw error;
    }
  };

  const assertOwnedRow = async (): Promise<void> => {
    if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost');
    const result = await rawQuery<{ ok: number }>(
      `select count(*)::int as ok from pg_locks
       where locktype = 'advisory' and pid = pg_backend_pid()
         and classid = ${WRITER_LOCK_KEY.classId}::oid
         and objid = ${WRITER_LOCK_KEY.objId}::oid
         and objsubid = 2 and granted`,
    );
    if (Number(result.rows[0]?.ok ?? 0) !== 1) {
      throw new SessionError('owner_lost', 'Writer advisory lock is not held by this session');
    }
  };

  const sampleDbClock = async (): Promise<{ dbTime: Date; rttMs: number; hostBefore: number; hostAfter: number; monoElapsed: number }> => {
    const hostBefore = Date.now();
    const monoBefore = performance.now();
    const result = await rawQuery<{ t: Date }>(
      `select date_trunc('milliseconds', clock_timestamp()) as t`,
    );
    const monoAfter = performance.now();
    const hostAfter = Date.now();
    const t = result.rows[0]?.t;
    if (!(t instanceof Date)) throw new SessionError('owner_lost', 'Could not sample DB clock');
    return {
      dbTime: t,
      rttMs: monoAfter - monoBefore,
      hostBefore,
      hostAfter,
      monoElapsed: monoAfter - monoBefore,
    };
  };

  const verifyClockSkew = async (): Promise<void> => {
    // One warm-up sample absorbs connection/first-query jitter; measured sample follows.
    await sampleDbClock();
    let sample = await sampleDbClock();
    if (sample.rttMs > MAX_CLOCK_RTT_MS) sample = await sampleDbClock();
    const monoWallDelta = Math.abs(sample.hostAfter - sample.hostBefore - sample.monoElapsed);
    if (sample.rttMs < 0 || sample.rttMs > MAX_CLOCK_RTT_MS) {
      throw new ClockSkewError(`Database clock round trip ${Math.round(sample.rttMs)}ms exceeds ${MAX_CLOCK_RTT_MS}ms`);
    }
    if (monoWallDelta > CLOCK_SKEW_TOLERANCE_MS) {
      throw new ClockSkewError('Host clock jumped during DB clock sampling');
    }
    const low = sample.hostBefore - CLOCK_SKEW_TOLERANCE_MS;
    const high = sample.hostAfter + CLOCK_SKEW_TOLERANCE_MS;
    const dbMs = sample.dbTime.getTime();
    if (dbMs < low || dbMs > high) {
      throw new ClockSkewError(
        `Database clock differs from host clock by more than ${CLOCK_SKEW_TOLERANCE_MS}ms`,
      );
    }
  };

  options.onEvent?.({ kind: 'checking_ledger' });
  try {
    const baselineTimeoutRow = await rawQuery<{ timeout_ms: string }>(
      `select setting as timeout_ms from pg_settings where name = 'statement_timeout'`,
    );
    const baselineTimeoutMs = Number(baselineTimeoutRow.rows[0]?.timeout_ms ?? '0');
    if (!Number.isSafeInteger(baselineTimeoutMs) || baselineTimeoutMs < 0) {
      throw new Error('could not determine baseline statement_timeout');
    }
    const startupTimeoutMs = effectiveStartupStatementTimeoutMs(baselineTimeoutMs);
    if (startupTimeoutMs !== baselineTimeoutMs) {
      await rawQuery(`set statement_timeout = ${startupTimeoutMs}`);
    }
    await rawQuery(`set application_name = 'gpu-price-ledger-daily'`);
    // Operational DML resolves public first and falls back to pg_catalog.
    await rawQuery(`set search_path = public, pg_catalog`);

    const lockResult = await rawQuery<{ acquired: boolean; pid: number }>(
      `select pg_try_advisory_lock(${WRITER_LOCK_KEY.classId}::int, ${WRITER_LOCK_KEY.objId}::int) as acquired,
              pg_backend_pid() as pid`,
    );
    backendPid = Number(lockResult.rows[0]?.pid ?? 0);
    acquired = lockResult.rows[0]?.acquired === true;
    if (!acquired) {
      normalFinish = true;
      return { busy: true, pid: backendPid };
    }
    await assertOwnedRow();

    if (options.verifyClock) {
      await verifyClockSkew();
    }

    let ledgerId = '';
    if (options.requireSchema ?? true) {
      const identity = await getLedgerIdentity(db);
      if (options.expectedProfile && identity.profile !== options.expectedProfile) {
        throw new Error(
          `Ledger profile is '${identity.profile}', expected '${options.expectedProfile}'.`,
        );
      }
      if (
        options.expectedProvisionDigest !== undefined &&
        identity.provisionDigest !== options.expectedProvisionDigest
      ) {
        throw new Error('CONFIG_DRIFT: ledger provision digest differs from reviewed config');
      }
      ledgerId = identity.ledgerId;
    }

    // Restore the operator/session baseline before the body: startup checks were bounded by the
    // tighter of that finite baseline and the startup deadline; command bodies keep their policy.
    if (startupTimeoutMs !== baselineTimeoutMs) {
      await rawQuery(`set statement_timeout = ${baselineTimeoutMs}`);
    }

    let bodyCompleted = false;
    const session: WriterSession = {
      db,
      backendPid,
      signal: abortController.signal,
      ledgerId,
      async assertOwned(): Promise<void> {
        await assertOwnedRow();
      },
      async transaction<T>(
        txBody: (trx: Transaction<Database>) => Promise<T>,
        txOptions?: WriterTransactionOptions,
      ): Promise<T> {
        if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost');
        await assertOwnedRow();
        bodyCompleted = false;
        commitRejection = undefined;
        try {
          let builder = db.transaction();
          if (txOptions?.isolationLevel) builder = builder.setIsolationLevel(txOptions.isolationLevel);
          if (txOptions?.readOnly) builder = builder.setAccessMode('read only');
          const value = await builder.execute(async (trx) => {
            if (txOptions?.readOnly) await sql`set transaction read only`.execute(trx);
            const result = await txBody(trx);
            bodyCompleted = true;
            return result;
          });
          return value;
        } catch (error) {
          if (bodyCompleted) {
            if (commitRejection !== undefined) throw commitRejection;
            if (isAbortedTransactionError(error)) throw error;
            throw new SessionError('commit_unknown', 'Transaction commit acknowledgement was lost', error);
          }
          if (error instanceof SessionError) throw error;
          if (lost || isLostSqlState(error)) {
            throw new SessionError('owner_lost', 'PostgreSQL session was lost during transaction', error);
          }
          throw error;
        }
      },
      async now(): Promise<Date> {
        const result = await rawQuery<{ t: Date }>(
          `select date_trunc('milliseconds', clock_timestamp()) as t`,
        );
        const t = result.rows[0]?.t;
        if (!(t instanceof Date)) throw new SessionError('owner_lost', 'Could not sample DB clock');
        return t;
      },
    };

    const value = await body(session);
    normalFinish = true;
    return { busy: false, ledgerId, value };
  } catch (error) {
    if (lost && !(error instanceof SessionError)) {
      throw new SessionError('owner_lost', 'PostgreSQL session was lost', error);
    }
    throw error;
  } finally {
    if (normalFinish) options.onEvent?.({ kind: 'finishing' });
    healthy = !lost;
    if (acquired && healthy) {
      try {
        const unlock = await rawQuery<{ released: boolean }>(
          `select pg_advisory_unlock(${WRITER_LOCK_KEY.classId}::int, ${WRITER_LOCK_KEY.objId}::int) as released`,
        );
        if (unlock.rows[0]?.released !== true) healthy = false;
      } catch {
        healthy = false;
      }
    }
    try {
      await db.destroy();
    } catch {
      // Pool adapter end is a no-op; ignore destruction noise on a poisoned session.
    }
    await disposeTransport();
  }
}

export async function withWriterSession<T>(
  connectionString: string,
  options: WriterSessionOptions,
  body: (session: WriterSession) => Promise<T>,
): Promise<T | { busy: true; pid: number }> {
  const result = await runWithWriterSession(connectionString, options, body);
  if (result.busy) return result;
  return result.value;
}

/** Abortable monotonic wait used by live collection loops. */
export async function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) throw new SessionError('owner_lost', 'Session aborted during wait');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SessionError('owner_lost', 'Session aborted during wait'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Short standalone transaction (used by the independent safety disable path). */
export async function withStandaloneTransaction<T>(
  connectionString: string,
  body: (query: <R extends pg.QueryResultRow>(text: string, params?: unknown[]) => Promise<pg.QueryResult<R>>) => Promise<T>,
  options: { lockTimeoutMs?: number } = {},
): Promise<T> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 10000,
  });
  client.on('error', () => {});
  await client.connect();
  const query = async <R extends pg.QueryResultRow>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>> => {
    return client.query<R>(text, params);
  };
  try {
    await query('begin');
    if (options.lockTimeoutMs !== undefined) {
      await query(`set local lock_timeout = ${Math.max(1, Math.trunc(options.lockTimeoutMs))}`);
    }
    const result = await body(query);
    await query('commit');
    return result;
  } catch (error) {
    try {
      await query('rollback');
    } catch {
      // Session may already be broken.
    }
    throw error;
  } finally {
    try {
      await client.end();
    } catch {
      // ignore
    }
  }
}
