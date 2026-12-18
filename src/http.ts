import 'reflect-metadata';
import { Controller, Get, Header, Inject, Module, Param, Query } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { Db } from './db.js';
import { getCoverage, getOffers, listConfigs, listMarkets } from './domain/query.js';
import { renderShoppingPage } from './domain/render.js';

const DB_TOKEN = 'DB';

@Controller()
export class AppController {
  constructor(@Inject(DB_TOKEN) private readonly db: Db) {}

  @Get('/')
  @Header('Content-Type', 'text/html; charset=utf-8')
  async home(
    @Query('market') market?: string,
    @Query('config') config?: string,
    @Query('board') board?: string,
  ): Promise<string> {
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
    const marketKey = market && market.length > 0 ? market : 'ru-moscow';
    return getOffers(this.db, {
      marketKey,
      configSlug: slug,
      ...(board && board.length > 0 ? { boardSlug: board } : {}),
    });
  }

  @Get('/v1/coverage')
  async coverage(@Query('market') market?: string) {
    const marketKey = market && market.length > 0 ? market : 'ru-moscow';
    return getCoverage(this.db, marketKey);
  }
}

export function buildAppModule(db: Db) {
  class AppModule {}
  Module({
    controllers: [AppController],
    providers: [{ provide: DB_TOKEN, useValue: db }],
  })(AppModule);
  return AppModule;
}

export async function createHttpApp(db: Db): Promise<INestApplication> {
  const app = await NestFactory.create(buildAppModule(db), { logger: false });
  await app.init();
  return app;
}
