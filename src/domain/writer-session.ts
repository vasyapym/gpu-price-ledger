import { performance } from 'node:perf_hooks';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { Database, Db } from '../db.js';
import { getLedgerIdentity, type LedgerProfile } from './profile-guard.js';

export const WRITER_LOCK_KEY = { classId: 1196444748, objId: 5 } as const;
export const WRITER_LOCK_SQL_FRAGMENT = 'pg_try_advisory_lock(1196444748::int, 5::int)';
export const CLOCK_SKEW_TOLERANCE_MS = 5000;
export const MAX_CLOCK_RTT_MS = 2000;
export const WRITER_STARTUP_STATEMENT_TIMEOUT_MS = 10_000;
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

export interface WriterSessionOptions {
  requireSchema?: boolean;
  expectedProfile?: LedgerProfile;
  verifyClock?: boolean;
  applicationName?: string;
  connectTimeoutMs?: number;
  /** Bounded pre-session cold-start connection retry for live collect/retry only. */
  coldStartRetry?: boolean;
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
        try {
          await client.end();
        } catch {
          // broken connect attempts are discarded
        }
      }
      if (!isTransientConnectFailure(error) || attempt >= attempts) {
        attachConnectAttempt(error, attempt);
        throw error;
      }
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

  const coldStart = options.coldStartRetry === true;
  const connected = await connectWriterClient<pg.Client>(connectionString, {
    attempts: coldStart ? COLD_START_CONNECT_ATTEMPTS : 1,
    delaysMs: coldStart ? COLD_START_RETRY_DELAYS_MS : [],
    connectTimeoutMs: options.connectTimeoutMs ?? 10000,
  });
  const client = connected.client;
  const abortController = new AbortController();
  let lost = false;
  let lostError: unknown = undefined;

  const latchLost = (error: unknown): void => {
    if (lost) return;
    lost = true;
    lostError = error;
    if (!abortController.signal.aborted) {
      abortController.abort(new Error('SESSION_LOST'));
    }
  };
  client.on('error', (error) => latchLost(error));
  client.on('end', () => latchLost(new Error('PostgreSQL session ended')));

  const queryFacade = {
    query: (text: string, parameters?: ReadonlyArray<unknown>) =>
      client.query(text, parameters as unknown[] | undefined),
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
  let backendPid = 0;

  const rawQuery = async <R extends pg.QueryResultRow>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>> => {
    if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost');
    try {
      return await client.query<R>(text, params);
    } catch (error) {
      if (lost || isLostSqlState(error)) {
        latchLost(error);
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
          if (lost) throw new SessionError('owner_lost', 'PostgreSQL session was lost around commit', lostError);
          return value;
        } catch (error) {
          if (error instanceof SessionError) throw error;
          if (lost || isLostSqlState(error)) {
            throw new SessionError('owner_lost', 'PostgreSQL session was lost during transaction', error);
          }
          if (bodyCompleted && !hasSqlState(error)) {
            throw new SessionError('commit_unknown', 'Transaction commit acknowledgement was lost', error);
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
    return { busy: false, ledgerId, value };
  } catch (error) {
    if (lost && !(error instanceof SessionError)) {
      throw new SessionError('owner_lost', 'PostgreSQL session was lost', error);
    }
    throw error;
  } finally {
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
    try {
      await client.end();
    } catch {
      // Broken sockets may reject end(); the process will not reuse this client.
    }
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
