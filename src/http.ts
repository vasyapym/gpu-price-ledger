import 'reflect-metadata';
import {
  ArgumentsHost,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  Header,
  HttpException,
  Inject,
  Module,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';
import type { Db } from './db.js';
import { LEDGER_SCHEMA_CONTRACT, type DatabaseProfileGuard } from './domain/profile-guard.js';
import { getCoverage, getHomeOffers, getOffers, listConfigs, listMarkets } from './domain/query.js';
import { createLiveReadContext, type ReadContext } from './domain/read-context.js';
import { renderShoppingPage } from './domain/render.js';
import { renderCoveragePage } from './domain/render-coverage.js';
import {
  FIXTURE_READ_PROFILE,
  getOperationCoverage,
  parseRequestedRange,
  type LedgerReadProfile,
} from './domain/operation-coverage.js';
import { ReadError, type ReadErrorCode } from './domain/read-errors.js';
import { DailyError } from './domain/errors.js';
import { escapeHtml } from './domain/html.js';
import { reviewedDescriptorForMarket } from './domain/reviewed-config.js';
import type { MarketConfig } from './domain/market-config.js';

export type ReadContextResolver = () => ReadContext;

export const DB_TOKEN = 'DB';
export const READ_CONTEXT_TOKEN = 'READ_CONTEXT';
export const LEDGER_PROFILE_TOKEN = 'LEDGER_PROFILE';
export const BOUND_MARKET_TOKEN = 'BOUND_MARKET';

export interface HttpAppOptions {
  readContextResolver?: ReadContextResolver;
  profileGuard?: DatabaseProfileGuard;
  /** Trusted startup-composed ledger read profile. Defaults to the fixture profile. */
  ledgerProfile?: LedgerReadProfile;
  /** Bound reviewed deployment market; defaults to ru-moscow fixture compatibility. */
  marketKey?: string;
  /** Alias for the bound default market. */
  defaultMarketKey?: string;
  /** Alias for the bound default market. */
  deploymentMarketKey?: string;
  /** Bound deployment descriptor object. */
  deployment?: { marketKey: string };
  /** Selected deployment config, when composed at startup. */
  config?: MarketConfig;
}

interface HttpRequestLike {
  originalUrl?: string;
  url?: string;
}

interface HttpResponseLike {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  json(body: unknown): unknown;
  send(body: string): unknown;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function invalidQuery(): never {
  throw new ReadError('INVALID_QUERY', 'Invalid query');
}

/** Parse the original raw query string before any framework parameter conversion. */
function parseReadQuery(originalUrl: string, allowed: ReadonlySet<string>): Map<string, string> {
  const raw = originalUrl.includes('?') ? originalUrl.slice(originalUrl.indexOf('?') + 1) : '';
  if (raw.length > 2048) invalidQuery();
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) invalidQuery();
  const seen = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(raw)) {
    if (
      key.length === 0 ||
      key.length > 64 ||
      key.length > 0 &&
        /[\u0000-\u001f\u007f]/.test(key) ||
      !allowed.has(key) ||
      seen.has(key) ||
      value.length === 0 ||
      value.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(value)
    ) {
      invalidQuery();
    }
    seen.set(key, value);
  }
  return seen;
}

function validateSlug(value: string): string {
  if (!SLUG_PATTERN.test(value)) invalidQuery();
  return value;
}

function marketFromQuery(query: ReadonlyMap<string, string>, defaultMarketKey: string): string {
  const value = query.get('market');
  return value === undefined ? defaultMarketKey : validateSlug(value);
}

function optionalSlug(query: ReadonlyMap<string, string>, key: string): string | undefined {
  const value = query.get(key);
  return value === undefined ? undefined : validateSlug(value);
}

function queryString(request: HttpRequestLike): string {
  const url = request.originalUrl ?? request.url ?? '/';
  return url.startsWith('/') ? url : `/${url}`;
}

function profileOrDefault(profile: LedgerReadProfile | undefined): LedgerReadProfile {
  const chosen = profile ?? FIXTURE_READ_PROFILE;
  if (
    (chosen.kind === 'fixture' && chosen.scheduleOrigin !== null) ||
    (chosen.kind === 'live' && chosen.scheduleOrigin !== 'live_http') ||
    (chosen.kind === 'simulation' && chosen.scheduleOrigin !== 'simulation')
  ) {
    throw new Error('Invalid ledger read profile');
  }
  return chosen;
}

@Controller()
export class AppController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(READ_CONTEXT_TOKEN) private readonly resolveReadContext: ReadContextResolver,
    @Inject(LEDGER_PROFILE_TOKEN) private readonly ledgerProfile: LedgerReadProfile,
    @Inject(BOUND_MARKET_TOKEN) private readonly boundMarketKey: string,
  ) {}

  @Get('/')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async home(@Req() request: HttpRequestLike): Promise<string> {
    const query = parseReadQuery(queryString(request), new Set(['market', 'config', 'board']));
    const marketKey = marketFromQuery(query, this.boundMarketKey);
    const configSlug = optionalSlug(query, 'config');
    const boardSlug = optionalSlug(query, 'board');
    const readContext = this.resolveReadContext();
    const result = await getHomeOffers(this.db, {
      marketKey,
      readContext,
      ...(configSlug !== undefined ? { configSlug } : {}),
      ...(boardSlug !== undefined ? { boardSlug } : {}),
    });
    if (result.kind === 'empty-catalog') {
      return '<!doctype html><html><body><h1>GPU Price Ledger</h1><p>No catalog configs.</p></body></html>';
    }
    return renderShoppingPage(result.dto);
  }

  @Get('/v1/markets')
  @Header('Cache-Control', 'no-store')
  async markets(@Req() request: HttpRequestLike) {
    parseReadQuery(queryString(request), new Set());
    return listMarkets(this.db);
  }

  @Get('/v1/configs')
  @Header('Cache-Control', 'no-store')
  async configs(@Req() request: HttpRequestLike) {
    parseReadQuery(queryString(request), new Set());
    return listConfigs(this.db);
  }

  @Get('/v1/configs/:slug/offers')
  @Header('Cache-Control', 'no-store')
  async offers(
    @Param('slug') slug: string,
    @Req() request: HttpRequestLike,
  ) {
    const query = parseReadQuery(queryString(request), new Set(['market', 'board']));
    const configSlug = validateSlug(slug);
    const marketKey = marketFromQuery(query, this.boundMarketKey);
    const boardSlug = optionalSlug(query, 'board');
    const readContext = this.resolveReadContext();
    return getOffers(this.db, {
      marketKey,
      configSlug,
      readContext,
      ...(boardSlug !== undefined ? { boardSlug } : {}),
    });
  }

  @Get('/v1/coverage')
  @Header('Cache-Control', 'no-store')
  async coverage(@Req() request: HttpRequestLike) {
    const query = parseReadQuery(queryString(request), new Set(['market']));
    const marketKey = marketFromQuery(query, this.boundMarketKey);
    const readContext = this.resolveReadContext();
    return getCoverage(this.db, marketKey, readContext);
  }

  @Get('/coverage')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async coveragePage(@Req() request: HttpRequestLike): Promise<string> {
    const query = parseReadQuery(queryString(request), new Set(['market', 'from', 'to']));
    const marketKey = marketFromQuery(query, this.boundMarketKey);
    const requestedRange = parseRequestedRange(query.get('from'), query.get('to'));
    const readContext = this.resolveReadContext();
    const report = await getOperationCoverage(this.db, {
      marketKey,
      context: readContext,
      profile: this.ledgerProfile,
      ...(requestedRange !== undefined ? { requestedRange } : {}),
    });
    return renderCoveragePage(report);
  }

  @Get('/v1/operation/coverage')
  @Header('Cache-Control', 'no-store')
  async operationCoverage(@Req() request: HttpRequestLike) {
    const query = parseReadQuery(queryString(request), new Set(['market', 'from', 'to']));
    const marketKey = marketFromQuery(query, this.boundMarketKey);
    const requestedRange = parseRequestedRange(query.get('from'), query.get('to'));
    const readContext = this.resolveReadContext();
    return getOperationCoverage(this.db, {
      marketKey,
      context: readContext,
      profile: this.ledgerProfile,
      ...(requestedRange !== undefined ? { requestedRange } : {}),
    });
  }

  @Get('/health')
  @Header('Cache-Control', 'no-store')
  async health(
    @Req() request: HttpRequestLike,
    @Res({ passthrough: true }) response: HttpResponseLike,
  ): Promise<{ status: 'ready' | 'unavailable'; database: 'ready' | 'unavailable' }> {
    parseReadQuery(queryString(request), new Set());
    try {
      const result = await sql<{ profile: string }>`
        select profile from ledger_identity where singleton and schema_contract = ${LEDGER_SCHEMA_CONTRACT}
      `.execute(this.db);
      if (
        result.rows.length === 1 &&
        result.rows[0]?.profile === this.ledgerProfile.kind
      ) {
        return { status: 'ready', database: 'ready' };
      }
    } catch {
      // Controlled unavailable state below; never expose driver or schema details.
    }
    response.status(503);
    return { status: 'unavailable', database: 'unavailable' };
  }
}

const SAFE_MESSAGES: Record<ReadErrorCode, string> = {
  INVALID_QUERY: 'Invalid query',
  INVALID_DATE: 'Invalid date',
  INVALID_RANGE: 'Invalid range',
  MARKET_NOT_FOUND: 'Market not found',
  CONFIG_NOT_FOUND: 'Configuration not found',
  READ_UNAVAILABLE: 'Ledger temporarily unavailable',
  READ_INCONSISTENT: 'Ledger data is inconsistent',
  INTERNAL_ERROR: 'Internal error',
};

function looksLikeDatabaseError(exception: unknown): boolean {
  if (!exception || typeof exception !== 'object') return false;
  const record = exception as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    detail?: unknown;
    hint?: unknown;
    severity?: unknown;
  };
  if (typeof record.code === 'string') {
    if (/^[0-9A-Z]{5}$/.test(record.code)) return true;
    if (
      /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|EHOSTUNREACH|EAI_AGAIN|PROTOCOL_)/.test(
        record.code,
      )
    ) {
      return true;
    }
  }
  if (
    typeof record.severity === 'string' ||
    typeof record.detail === 'string' ||
    typeof record.hint === 'string'
  ) {
    return true;
  }
  if (typeof record.message === 'string') {
    return /connection terminated|timeout exceeded|query read timeout|read timeout|connection timeout|terminating connection|client has encountered a connection error|timeout expired|cancel(l)?ing statement/i.test(
      record.message,
    );
  }
  return false;
}

function wantsHtml(path: string): boolean {
  return path === '/' || path === '/coverage' || path.startsWith('/?');
}

function errorDocument(message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPU Price Ledger — Error</title>
</head>
<body>
  <h1>GPU Price Ledger</h1>
  <p>${escapeHtml(message)}</p>
</body>
</html>`;
}

@Catch()
export class ReadHttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<HttpResponseLike>();
    const request = http.getRequest<HttpRequestLike>();
    const path = queryString(request).split('?')[0] ?? '/';
    response.setHeader('Cache-Control', 'no-store');
    let status = 500;
    let code: string = 'INTERNAL_ERROR';
    let message = SAFE_MESSAGES.INTERNAL_ERROR;
    if (exception instanceof ReadError) {
      status = exception.status;
      code = exception.code;
      message = SAFE_MESSAGES[exception.code];
    } else if (exception instanceof DailyError) {
      if (exception.code === 'INVALID_DATE') {
        status = 400;
        code = 'INVALID_DATE';
        message = SAFE_MESSAGES.INVALID_DATE;
      } else if (exception.code === 'INVALID_RANGE') {
        status = 400;
        code = 'INVALID_RANGE';
        message = SAFE_MESSAGES.INVALID_RANGE;
      } else if (exception.code === 'INVALID_USAGE') {
        status = 400;
        code = 'INVALID_QUERY';
        message = SAFE_MESSAGES.INVALID_QUERY;
      } else {
        status = 500;
        code = 'INTERNAL_ERROR';
        message = SAFE_MESSAGES.INTERNAL_ERROR;
      }
    } else if (exception instanceof HttpException) {
      const httpStatus = exception.getStatus();
      if (httpStatus === 404) {
        status = 404;
        code = 'NOT_FOUND';
        message = 'Not found';
      } else if (httpStatus === 405) {
        status = 405;
        code = 'METHOD_NOT_ALLOWED';
        message = 'Method not allowed';
      } else if (httpStatus === 400) {
        status = 400;
        code = 'INVALID_QUERY';
        message = SAFE_MESSAGES.INVALID_QUERY;
      } else {
        status = 500;
        code = 'INTERNAL_ERROR';
        message = SAFE_MESSAGES.INTERNAL_ERROR;
      }
    } else if (looksLikeDatabaseError(exception)) {
      status = 503;
      code = 'READ_UNAVAILABLE';
      message = SAFE_MESSAGES.READ_UNAVAILABLE;
    }
    if (wantsHtml(path)) {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.status(status);
      response.send(errorDocument(message));
    } else {
      response.status(status);
      response.json({ error: { code, message } });
    }
  }
}

export function buildAppModule(
  db: Db,
  options: {
    readContextResolver: ReadContextResolver;
    ledgerProfile: LedgerReadProfile;
    boundMarketKey: string;
  },
) {
  class AppModule {}
  Module({
    controllers: [AppController],
    providers: [
      { provide: DB_TOKEN, useValue: db },
      { provide: READ_CONTEXT_TOKEN, useValue: options.readContextResolver },
      { provide: LEDGER_PROFILE_TOKEN, useValue: options.ledgerProfile },
      { provide: BOUND_MARKET_TOKEN, useValue: options.boundMarketKey },
    ],
  })(AppModule);
  return AppModule;
}

export async function createHttpApp(db: Db, options: HttpAppOptions = {}): Promise<INestApplication> {
  if (options.profileGuard) {
    await options.profileGuard.assertOperationalDatabase(db);
  }
  const readContextResolver = options.readContextResolver ?? (() => createLiveReadContext());
  const ledgerProfile = profileOrDefault(options.ledgerProfile);
  const boundMarketKey =
    options.config?.market.key ??
    options.marketKey ??
    options.defaultMarketKey ??
    options.deploymentMarketKey ??
    options.deployment?.marketKey ??
    'ru-moscow';
  reviewedDescriptorForMarket(boundMarketKey);
  const app = await NestFactory.create(
    buildAppModule(db, { readContextResolver, ledgerProfile, boundMarketKey }),
    { logger: false },
  );
  app.useGlobalFilters(new ReadHttpExceptionFilter());
  await app.init();
  return app;
}
