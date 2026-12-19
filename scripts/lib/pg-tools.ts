import { spawn } from 'node:child_process';
import { chmod, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export class RecoveryError extends Error {
  readonly code: string;
  readonly status: 'refused' | 'error' | 'indeterminate' | 'blocked';
  readonly exitCode: number;
  readonly stage: string;
  readonly info: Record<string, unknown>;
  constructor(
    code: string,
    options: {
      status?: 'refused' | 'error' | 'indeterminate' | 'blocked';
      exitCode?: number;
      stage?: string;
      message?: string;
      info?: Record<string, unknown>;
    } = {},
  ) {
    super(options.message ?? code);
    this.name = 'RecoveryError';
    this.code = code;
    this.status = options.status ?? 'refused';
    this.exitCode = options.exitCode ?? 4;
    this.stage = options.stage ?? 'input';
    this.info = options.info ?? {};
  }
}

export type SupportedSslMode = 'disable' | 'verify-full';

export interface ParsedPostgresConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslmode: SupportedSslMode;
  sslrootcert?: string;
  sslcert?: string;
  sslkey?: string;
}

const CONTROL_CHARS = /[\u0000\r\n]/;
const WILDCARD_CHARS = /[*]/;
const ALLOWED_QUERY_KEYS = new Set(['sslmode', 'sslrootcert', 'sslcert', 'sslkey']);
const POOLER_HOST = /[-.]pooler(?:\b|\.)/i;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
  );
}

function reject(code: string, message = code): never {
  throw new RecoveryError(code, { status: 'refused', exitCode: 4, stage: 'connection', message });
}

function decodeUrlPart(raw: string, label: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    reject('UNSUPPORTED_CONNECTION_URL', `invalid ${label} encoding`);
  }
  if (CONTROL_CHARS.test(decoded)) reject('UNSUPPORTED_CONNECTION_URL', `invalid ${label} characters`);
  return decoded;
}

function validatePlainField(value: string, label: string): string {
  if (value.length === 0 || CONTROL_CHARS.test(value) || WILDCARD_CHARS.test(value)) {
    reject('UNSUPPORTED_CONNECTION_URL', `invalid ${label}`);
  }
  return value;
}

function validateTlsPath(value: string, label: string): string {
  if (value.length === 0 || CONTROL_CHARS.test(value) || WILDCARD_CHARS.test(value)) {
    reject('UNSUPPORTED_TLS_OPTION', `invalid ${label}`);
  }
  if (!path.isAbsolute(value)) reject('UNSUPPORTED_TLS_OPTION', `${label} must be absolute`);
  return value;
}

/**
 * Parse the single direct PostgreSQL target accepted by operational backup/recovery.
 * Rejects pooler hosts, duplicate/unknown query options, ambient override style parameters and
 * TLS modes that do not verify the server identity.
 */
export function parseOperationalConnection(raw: string): ParsedPostgresConnection {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    reject('DATABASE_URL_REQUIRED', 'explicit DATABASE_URL is required');
  }
  const trimmed = raw.trim();
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    reject('UNSUPPORTED_CONNECTION_URL', 'PostgreSQL URL required');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    reject('UNSUPPORTED_CONNECTION_URL', 'invalid PostgreSQL URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    reject('UNSUPPORTED_CONNECTION_URL', 'PostgreSQL URL required');
  }
  if (url.hash) reject('UNSUPPORTED_CONNECTION_URL', 'URL fragments are not supported');

  const query = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!ALLOWED_QUERY_KEYS.has(key)) reject('UNSUPPORTED_CONNECTION_OPTION', `unsupported option: ${key}`);
    if (query.has(key)) reject('DUPLICATE_CONNECTION_OPTION', `duplicate option: ${key}`);
    if (value.length === 0 || CONTROL_CHARS.test(value) || WILDCARD_CHARS.test(value)) {
      reject('UNSUPPORTED_CONNECTION_OPTION', `invalid option: ${key}`);
    }
    query.set(key, value);
  }

  const rawHost = url.hostname;
  if (!rawHost) reject('UNSUPPORTED_CONNECTION_URL', 'explicit host is required');
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  validatePlainField(host, 'host');
  if (host.includes(',') || /\s/.test(host) || host.includes('/')) {
    reject('UNSUPPORTED_CONNECTION_URL', 'single direct host required');
  }
  if (POOLER_HOST.test(host)) {
    reject('WRITER_SESSION_REQUIRED', 'direct PostgreSQL session required; transaction pooler endpoints are refused');
  }

  let port = 5432;
  if (url.port.length > 0) {
    if (!/^\d{1,5}$/.test(url.port)) reject('UNSUPPORTED_CONNECTION_URL', 'invalid port');
    port = Number(url.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      reject('UNSUPPORTED_CONNECTION_URL', 'invalid port');
    }
  }

  const user = validatePlainField(decodeUrlPart(url.username, 'user'), 'user');
  if (user.length === 0) reject('UNSUPPORTED_CONNECTION_URL', 'explicit user is required');
  const password = decodeUrlPart(url.password, 'password');
  if (password.length === 0) reject('UNSUPPORTED_CONNECTION_URL', 'explicit password is required');

  const rawPath = url.pathname;
  if (!rawPath.startsWith('/') || rawPath.length <= 1 || rawPath.slice(1).includes('/')) {
    reject('UNSUPPORTED_CONNECTION_URL', 'explicit single database name is required');
  }
  const database = validatePlainField(decodeUrlPart(rawPath.slice(1), 'database'), 'database');
  if (database.includes('/')) reject('UNSUPPORTED_CONNECTION_URL', 'explicit single database name is required');

  const requestedSslMode = query.get('sslmode');
  let sslmode: SupportedSslMode;
  if (requestedSslMode === undefined) {
    if (!isLoopbackHost(host)) {
      reject('TLS_REQUIRED', 'remote connections require sslmode=verify-full');
    }
    sslmode = 'disable';
  } else if (requestedSslMode === 'disable' || requestedSslMode === 'verify-full') {
    sslmode = requestedSslMode;
  } else {
    reject('UNSUPPORTED_TLS_MODE', 'only sslmode=verify-full (or loopback disable) is supported');
  }
  if (sslmode === 'disable' && !isLoopbackHost(host)) {
    reject('TLS_REQUIRED', 'remote connections require sslmode=verify-full');
  }

  const rootCert = query.get('sslrootcert');
  const cert = query.get('sslcert');
  const key = query.get('sslkey');
  if (sslmode === 'disable' && (rootCert || cert || key)) {
    reject('CONFLICTING_CONNECTION_OPTION', 'TLS files conflict with sslmode=disable');
  }
  if (sslmode === 'verify-full' && !isLoopbackHost(host) && rootCert === undefined) {
    reject(
      'TLS_ROOT_CERT_REQUIRED',
      'remote sslmode=verify-full requires explicit absolute sslrootcert shared by Node and libpq',
    );
  }

  return {
    host,
    port,
    database,
    user,
    password,
    sslmode,
    ...(rootCert !== undefined ? { sslrootcert: validateTlsPath(rootCert, 'sslrootcert') } : {}),
    ...(cert !== undefined ? { sslcert: validateTlsPath(cert, 'sslcert') } : {}),
    ...(key !== undefined ? { sslkey: validateTlsPath(key, 'sslkey') } : {}),
  };
}

/** Explicit normalized URL so pg/libpq never fall back to ambient PG* connection variables. */
export function connectionToUrl(connection: ParsedPostgresConnection): string {
  const host = connection.host.includes(':') ? `[${connection.host}]` : connection.host;
  const params = new URLSearchParams();
  params.set('sslmode', connection.sslmode);
  if (connection.sslrootcert) params.set('sslrootcert', connection.sslrootcert);
  if (connection.sslcert) params.set('sslcert', connection.sslcert);
  if (connection.sslkey) params.set('sslkey', connection.sslkey);
  return `postgres://${encodeURIComponent(connection.user)}:${encodeURIComponent(connection.password)}@${host}:${connection.port}/${encodeURIComponent(connection.database)}?${params.toString()}`;
}

export function escapePgPassField(value: string): string {
  if (CONTROL_CHARS.test(value)) reject('UNSUPPORTED_CONNECTION_URL', 'pgpass field contains control characters');
  return value.replace(/([\\:])/g, '\\$1');
}

export function formatPgPassLine(connection: Pick<ParsedPostgresConnection, 'host' | 'port' | 'database' | 'user' | 'password'>): string {
  const host = validatePlainField(connection.host, 'host');
  const database = validatePlainField(connection.database, 'database');
  const user = validatePlainField(connection.user, 'user');
  if (!Number.isSafeInteger(connection.port) || connection.port <= 0 || connection.port > 65535) {
    reject('UNSUPPORTED_CONNECTION_URL', 'invalid port');
  }
  if (CONTROL_CHARS.test(connection.password)) {
    reject('UNSUPPORTED_CONNECTION_URL', 'pgpass field contains control characters');
  }
  const fields = [host, String(connection.port), database, user, connection.password].map(escapePgPassField);
  return `${fields.join(':')}\n`;
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export async function withTemporaryPgPass<T>(
  connection: ParsedPostgresConnection,
  body: (passfilePath: string) => Promise<T>,
): Promise<T> {
  const repoRoot = await realpath(path.resolve('.')).catch(() => path.resolve('.'));
  const dir = await mkdtemp(path.join(tmpdir(), 'gpu-ledger-pgpass-'));
  let primaryError: unknown = null;
  let result: T | undefined;
  try {
    await chmod(dir, 0o700);
    const canonicalDir = await realpath(dir);
    if (isPathInside(repoRoot, canonicalDir)) {
      reject('PGPASS_LOCATION_REFUSED', 'temporary credential directory must be outside the repository');
    }
    const passfilePath = path.join(dir, 'pgpass');
    const line = formatPgPassLine(connection);
    const handle = await open(passfilePath, 'wx', 0o600);
    try {
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(passfilePath, 0o600);
    result = await body(passfilePath);
  } catch (error) {
    primaryError = error;
  }
  let cleanupFailed = false;
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    cleanupFailed = true;
  }
  if (cleanupFailed) {
    if (primaryError !== null) {
      console.error('PGPASS_CLEANUP_FAILED');
      throw primaryError;
    }
    throw new RecoveryError('PGPASS_CLEANUP_FAILED', {
      status: 'error',
      exitCode: 1,
      stage: 'preflight',
      message: 'temporary credential directory cleanup failed',
    });
  }
  if (primaryError !== null) throw primaryError;
  return result as T;
}

/** Deliberately constructed libpq environment; never spreads process.env and never includes a URI. */
export function buildPgEnvironment(
  connection: ParsedPostgresConnection,
  passfilePath: string,
  options: { includePath?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = {
    PGHOST: connection.host,
    PGPORT: String(connection.port),
    PGDATABASE: connection.database,
    PGUSER: connection.user,
    PGPASSFILE: passfilePath,
    PGCONNECT_TIMEOUT: '10',
    PGSSLMODE: connection.sslmode,
  };
  if (connection.sslmode === 'verify-full') env['PGGSSENCMODE'] = 'disable';
  if (connection.sslrootcert) env['PGSSLROOTCERT'] = connection.sslrootcert;
  if (connection.sslcert) env['PGSSLCERT'] = connection.sslcert;
  if (connection.sslkey) env['PGSSLKEY'] = connection.sslkey;
  if (options.includePath) env['PATH'] = process.env.PATH ?? '';
  return env;
}

export interface RunPgToolOptions {
  program: string;
  args: string[];
  env: Record<string, string>;
  stage: string;
  signal?: AbortSignal;
  captureStdout?: boolean;
  timeoutMs?: number;
}

export interface RunPgToolResult {
  stdout: string;
  exitCode: number;
}

export async function runPgTool(options: RunPgToolOptions): Promise<RunPgToolResult> {
  if (options.signal?.aborted) {
    throw new RecoveryError('SESSION_LOST', {
      status: 'indeterminate',
      exitCode: 1,
      stage: options.stage,
    });
  }
  return new Promise<RunPgToolResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let stdout = '';
    const child = spawn(options.program, options.args, {
      env: options.env,
      shell: false,
      stdio: ['ignore', options.captureStdout ? 'pipe' : 'ignore', 'ignore'],
    });
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const terminate = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // process may already have exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000);
      killTimer.unref?.();
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, Math.max(1, Math.trunc(options.timeoutMs)));
      timeoutTimer.unref?.();
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (stdout.length < 8192) stdout += chunk.slice(0, 8192 - stdout.length);
      });
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      finish(() =>
        reject(
          new RecoveryError('PG_TOOL_START_FAILED', {
            status: 'refused',
            exitCode: 4,
            stage: options.stage,
            info: { errorCode: typeof error.code === 'string' ? error.code : 'UNKNOWN' },
          }),
        ),
      );
    });
    child.once('close', (code, signal) => {
      finish(() => {
        if (spawnError) return;
        if (aborted) {
          reject(
            new RecoveryError('SESSION_LOST', {
              status: 'indeterminate',
              exitCode: 1,
              stage: options.stage,
              info: { childExitCode: code, childSignal: signal },
            }),
          );
          return;
        }
        if (timedOut) {
          reject(
            new RecoveryError('PG_TOOL_TIMEOUT', {
              status: 'refused',
              exitCode: 4,
              stage: options.stage,
              info: { childExitCode: code, childSignal: signal },
            }),
          );
          return;
        }
        if (code !== 0 || signal !== null) {
          reject(
            new RecoveryError('PG_TOOL_FAILED', {
              status: 'error',
              exitCode: 1,
              stage: options.stage,
              info: { childExitCode: code, childSignal: signal },
            }),
          );
          return;
        }
        resolve({ stdout, exitCode: code });
      });
    });
  });
}

export type PgToolName = 'pg_dump' | 'pg_restore' | 'psql';

export interface PgToolVersionInfo {
  name: PgToolName;
  program: string;
  version: string;
  major: number;
  minor: number | null;
}

export interface PgToolInspection {
  ok: boolean;
  info?: PgToolVersionInfo;
  reason?: 'missing' | 'not_executable' | 'nonzero_exit' | 'unparseable' | 'timeout' | 'spawn_failed';
  errorCode?: string;
  observedMajor?: number;
}

export async function resolvePgProgram(
  name: PgToolName,
  binDir?: string | undefined,
): Promise<string> {
  if (binDir === undefined) return name;
  if (!path.isAbsolute(binDir)) {
    throw new RecoveryError('PG_BIN_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'GPU_LEDGER_PG_BIN must be an explicit absolute directory',
    });
  }
  let info;
  try {
    info = await lstat(binDir);
  } catch {
    throw new RecoveryError('PG_BIN_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'GPU_LEDGER_PG_BIN directory does not exist',
    });
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new RecoveryError('PG_BIN_INVALID', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
      message: 'GPU_LEDGER_PG_BIN must be a real directory',
    });
  }
  return path.join(binDir, name);
}

function parseVersionOutput(name: PgToolName, program: string, stdout: string): PgToolVersionInfo {
  const firstLine = stdout.trim().split(/\r?\n/, 1)[0] ?? '';
  const clean = firstLine.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
  const match = /^(pg_dump|pg_restore|psql)\s+\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/i.exec(clean);
  if (!match || match[1]?.toLowerCase() !== name || !match[2]) {
    throw new RecoveryError('PG_TOOL_VERSION_UNPARSEABLE', {
      status: 'refused',
      exitCode: 4,
      stage: 'preflight',
    });
  }
  return {
    name,
    program,
    version: clean,
    major: Number(match[2]),
    minor: match[3] !== undefined ? Number(match[3]) : null,
  };
}

export async function inspectPgTool(
  name: PgToolName,
  options: { binDir?: string | undefined } = {},
): Promise<PgToolInspection> {
  const program = await resolvePgProgram(name, options.binDir);
  try {
    const result = await runPgTool({
      program,
      args: ['--version'],
      env: path.isAbsolute(program) ? {} : { PATH: process.env.PATH ?? '' },
      stage: 'preflight',
      captureStdout: true,
      timeoutMs: 10_000,
    });
    try {
      const info = parseVersionOutput(name, program, result.stdout);
      return { ok: true, info };
    } catch {
      return { ok: false, reason: 'unparseable' };
    }
  } catch (error) {
    if (!(error instanceof RecoveryError)) {
      return { ok: false, reason: 'spawn_failed' };
    }
    if (error.code === 'PG_TOOL_START_FAILED') {
      const errorCode = typeof error.info.errorCode === 'string' ? error.info.errorCode : 'UNKNOWN';
      const reason: PgToolInspection['reason'] =
        errorCode === 'ENOENT' ? 'missing' : errorCode === 'EACCES' || errorCode === 'ENOEXEC' || errorCode === 'EBADARCH' ? 'not_executable' : 'spawn_failed';
      return { ok: false, reason, errorCode };
    }
    if (error.code === 'PG_TOOL_TIMEOUT') return { ok: false, reason: 'timeout' };
    if (error.code === 'PG_TOOL_FAILED') return { ok: false, reason: 'nonzero_exit' };
    return { ok: false, reason: 'spawn_failed' };
  }
}
