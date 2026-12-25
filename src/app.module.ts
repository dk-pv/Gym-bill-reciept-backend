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
  type DatabaseErrorCategory,
  databaseProblem,
  DB_NOT_SET_UP,
  DB_UNREACHABLE,
  PrismaService,
} from './database/prisma.service.js';
import { CsrfGuard } from './common/http.js';
import { AuthModule } from './auth/auth.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AdminAuthGuard } from './auth/auth.guard.js';
import { SettingsModule } from './settings/settings.controller.js';
import { CatalogueModule } from './catalogue/catalogue.controller.js';
import { PlansModule } from './plans/plans.controller.js';
import { MembersModule } from './members/members.controller.js';
import { ReceiptsModule } from './receipts/receipts.controller.js';
import { StaffModule } from './staff/staff.controller.js';

/** Requests per client IP per minute, across all routes. */
export const RATE_LIMIT = 300;

const HEALTH_CATEGORY_LABEL: Record<DatabaseErrorCategory, string> = {
  schema_not_ready: 'Schema not ready',
  pool_exhausted: 'Connection pool exhausted',
  connection_timeout: 'Connection timeout',
  auth_failed: 'Database authentication failed',
  database_unavailable: 'Database unavailable',
};

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /** Process liveness probe: zero database queries, safe for frequent host checks. */
  @SkipThrottle()
  @Get('live')
  live(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return { status: 'ok', process: 'alive' };
  }

  /** Explicit readiness alias matching /api/v1/health. */
  @SkipThrottle()
  @Get('ready')
  ready(@Res({ passthrough: true }) res: Response) {
    return this.check(res);
  }

  /**
   * 200 when the database is reachable and has every migration of this build applied;
   * 503 when shutting down, unreachable, pool-exhausted, timed out, auth-failed, or schema-unmigrated.
   */
  @SkipThrottle()
  @Get()
  async check(@Res({ passthrough: true }) res: Response) {
    // Fetchable by the web app even without CORS (also on a 503), so it can tell a stopped
    // server from one that refuses the page's address. The body says nothing secret.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (this.prisma.isShuttingDown) {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
        reason: 'shutting_down',
        category: 'Server shutting down',
        message: 'Server is shutting down. Please retry shortly.',
      });
    }
    let schema: Awaited<ReturnType<PrismaService['schemaStatus']>>;
    try {
      // Fail fast on health probes so a downed DB returns 503 within one connect timeout
      // instead of stacking retries past Render or uptime-monitor timeouts.
      schema = await this.prisma.schemaStatus({ retries: 0 });
    } catch (e) {
      const problem = databaseProblem(e);
      const reason = problem?.category ?? 'database_unavailable';
      throw new ServiceUnavailableException({
        status: 'error',
        database: problem?.database ?? 'down',
        ...(reason === 'schema_not_ready' ? { schema: 'not set up' } : {}),
        reason,
        category: HEALTH_CATEGORY_LABEL[reason],
        message: problem?.message ?? DB_UNREACHABLE,
      });
    }
    if (!schema.ready) {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'up',
        schema: 'not set up',
        reason: 'schema_not_ready',
        category: HEALTH_CATEGORY_LABEL.schema_not_ready,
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
    AuditModule,
    AuthModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: RATE_LIMIT }]),
    SettingsModule,
    CatalogueModule,
    PlansModule,
    MembersModule,
    ReceiptsModule,
    StaffModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: AdminAuthGuard },
  ],
})
export class AppModule {}
