import {
  Controller,
  Get,
  Module,
  ServiceUnavailableException,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ApiTags } from '@nestjs/swagger';
import {
  SkipThrottle,
  ThrottlerGuard,
  ThrottlerModule,
} from '@nestjs/throttler';
import { CoreModule, PrismaService } from './database/prisma.service.js';
import { CsrfGuard } from './common/http.js';
import { SettingsModule } from './settings/settings.controller.js';
import { CatalogueModule } from './catalogue/catalogue.controller.js';
import { ReceiptsModule } from './receipts/receipts.controller.js';

/** Requests per client IP per minute, across all routes. */
export const RATE_LIMIT = 300;

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /** Liveness plus a database round trip; 503 when the database is unreachable. */
  @SkipThrottle()
  @Get()
  async check() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
      });
    }
    return { status: 'ok', database: 'up' };
  }
}

// ponytail: in-memory rate-limit counters, fine for one API instance; use a shared
// throttler store (e.g. Redis) before running several.
@Module({
  imports: [
    CoreModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: RATE_LIMIT }]),
    SettingsModule,
    CatalogueModule,
    ReceiptsModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
  ],
})
export class AppModule {}
