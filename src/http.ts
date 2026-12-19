import 'reflect-metadata';
import { Controller, Get, Header, Inject, Module, Param, Query } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { Db } from './db.js';
import type { DatabaseProfileGuard } from './domain/profile-guard.js';
import { getCoverage, getOffers, listConfigs, listMarkets } from './domain/query.js';
import { createLiveReadContext, type ReadContext } from './domain/read-context.js';
import { renderShoppingPage } from './domain/render.js';

export type ReadContextResolver = () => ReadContext;

export const DB_TOKEN = 'DB';
export const READ_CONTEXT_TOKEN = 'READ_CONTEXT';

export interface HttpAppOptions {
  readContextResolver?: ReadContextResolver;
  profileGuard?: DatabaseProfileGuard;
}

@Controller()
export class AppController {
  constructor(
    @Inject(DB_TOKEN) private readonly db: Db,
    @Inject(READ_CONTEXT_TOKEN) private readonly resolveReadContext: ReadContextResolver,
  ) {}

  @Get('/')
  @Header('Content-Type', 'text/html; charset=utf-8')
  async home(
    @Query('market') market?: string,
    @Query('config') config?: string,
    @Query('board') board?: string,
  ): Promise<string> {
    const readContext = this.resolveReadContext();
    const marketKey = market && market.length > 0 ? market : 'ru-moscow';
    let configSlug = config;
    if (!configSlug) {
      const configs = await listConfigs(this.db);
      configSlug = configs[0]?.slug;
      if (!configSlug) return '<!doctype html><html><body><h1>GPU Price Ledger</h1><p>No catalog configs.</p></body></html>';
    }
    const dto = await getOffers(this.db, {
      marketKey,
      configSlug,
      readContext,
      ...(board && board.length > 0 ? { boardSlug: board } : {}),
    });
    return renderShoppingPage(dto);
  }

  @Get('/v1/markets')
  async markets() {
    return listMarkets(this.db);
  }

  @Get('/v1/configs')
  async configs() {
    return listConfigs(this.db);
  }

  @Get('/v1/configs/:slug/offers')
  async offers(
    @Param('slug') slug: string,
    @Query('market') market?: string,
    @Query('board') board?: string,
  ) {
    const readContext = this.resolveReadContext();
    const marketKey = market && market.length > 0 ? market : 'ru-moscow';
    return getOffers(this.db, {
      marketKey,
      configSlug: slug,
      readContext,
      ...(board && board.length > 0 ? { boardSlug: board } : {}),
    });
  }

  @Get('/v1/coverage')
  async coverage(@Query('market') market?: string) {
    const readContext = this.resolveReadContext();
    const marketKey = market && market.length > 0 ? market : 'ru-moscow';
    return getCoverage(this.db, marketKey, readContext);
  }
}

export function buildAppModule(db: Db, options: { readContextResolver: ReadContextResolver }) {
  class AppModule {}
  Module({
    controllers: [AppController],
    providers: [
      { provide: DB_TOKEN, useValue: db },
      { provide: READ_CONTEXT_TOKEN, useValue: options.readContextResolver },
    ],
  })(AppModule);
  return AppModule;
}

export async function createHttpApp(db: Db, options: HttpAppOptions = {}): Promise<INestApplication> {
  if (options.profileGuard) {
    await options.profileGuard.assertOperationalDatabase(db);
  }
  const readContextResolver = options.readContextResolver ?? (() => createLiveReadContext());
  const app = await NestFactory.create(buildAppModule(db, { readContextResolver }), { logger: false });
  await app.init();
  return app;
}
