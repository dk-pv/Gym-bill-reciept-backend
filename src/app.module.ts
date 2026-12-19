import {
  Controller,
  Get,
  Module,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';
import { APP_GUARD } from '@nestjs/core';
import { ApiTags } from '@nestjs/swagger';
import {
  SkipThrottle,
  ThrottlerGuard,
  ThrottlerModule,
} from '@nestjs/throttler';
import {
  CoreModule,
  DB_NOT_SET_UP,
  DB_UNREACHABLE,
  PrismaService,
} from './database/prisma.service.js';
import { CsrfGuard } from './common/http.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminAuthGuard } from './auth/auth.guard.js';
import { SettingsModule } from './settings/settings.controller.js';
import { CatalogueModule } from './catalogue/catalogue.controller.js';
import { ReceiptsModule } from './receipts/receipts.controller.js';

/** Requests per client IP per minute, across all routes. */
export const RATE_LIMIT = 300;

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 200 when the database is reachable and has every migration of this build applied;
   * 503 when it is unreachable, or not set up (lists the migrations not applied).
   */
  @SkipThrottle()
  @Get()
  async check(@Res({ passthrough: true }) res: Response) {
    // Fetchable by the web app even without CORS (also on a 503), so it can tell a stopped
    // server from one that refuses the page's address. The body says nothing secret.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    let schema: Awaited<ReturnType<PrismaService['schemaStatus']>>;
    try {
      schema = await this.prisma.schemaStatus();
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
        message: DB_UNREACHABLE,
      });
    }
    if (!schema.ready) {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'up',
        schema: 'not set up',
        pending: schema.pending,
        message: DB_NOT_SET_UP,
      });
    }
    return { status: 'ok', database: 'up', schema: 'ready' };
  }
}

// ponytail: in-memory rate-limit counters, fine for one API instance; use a shared
// throttler store (e.g. Redis) before running several.
@Module({
  imports: [
    CoreModule,
    AuthModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: RATE_LIMIT }]),
    SettingsModule,
    CatalogueModule,
    ReceiptsModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: AdminAuthGuard },
  ],
})
export class AppModule {}
