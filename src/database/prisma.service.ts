import { Global, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppConfig } from '../config.js';

/** P2002 = unique constraint violated, P2025 = record to update not found. */
export const isPrismaError = (e: unknown, code: 'P2002' | 'P2025') =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;

/** Postgres schema holding every table of this app (must match prisma.config.ts). */
export const DB_SCHEMA = 'gym_billing';

export const pgAdapter = (connectionString: string) =>
  new PrismaPg(
    // Fail fast instead of hanging when the database is unreachable.
    { connectionString, connectionTimeoutMillis: 10_000 },
    { schema: DB_SCHEMA },
  );

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: AppConfig) {
    super({ adapter: pgAdapter(config.databaseUrl) });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/** Config and database access, available to every module. */
@Global()
@Module({
  providers: [AppConfig, PrismaService],
  exports: [AppConfig, PrismaService],
})
export class CoreModule {}
