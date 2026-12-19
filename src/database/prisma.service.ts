import { existsSync, readdirSync } from 'node:fs';
import {
  Global,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppConfig } from '../config.js';
import { StorageService } from '../storage/storage.service.js';

/** P2002 = unique constraint violated, P2025 = record to update not found. */
export const isPrismaError = (e: unknown, code: 'P2002' | 'P2025') =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;

/** Postgres schema holding every table of this app (must match prisma.config.ts). */
export const DB_SCHEMA = 'gym_billing';

/** The migrations this build expects (backend/prisma/migrations), oldest first. */
const MIGRATIONS_DIR = new URL('../../prisma/migrations/', import.meta.url);
export const MIGRATIONS = existsSync(MIGRATIONS_DIR)
  ? readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  : [];

export const DB_NOT_SET_UP =
  'The receipt database is not set up: its tables are missing or out of date. ' +
  'Apply the database migrations to the dedicated BAR N BOX database (backend docs/DEPLOYMENT.md).';
export const DB_UNREACHABLE =
  'Cannot connect to the receipt database. Check that it is running and that DATABASE_URL is correct.';

/**
 * A database problem only the operator can fix, or undefined. The log text names the missing
 * table or column, or the connection error code, never the error message (it can quote data).
 */
export function databaseProblem(e: unknown) {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return undefined;
  if (e.code === 'P2021' || e.code === 'P2022') {
    const cause = (
      e.meta?.driverAdapterError as
        | { cause?: { table?: string; column?: string } }
        | undefined
    )?.cause;
    const what = cause?.table
      ? `table ${cause.table}`
      : cause?.column
        ? `column ${cause.column}`
        : 'a table or column';
    return {
      message: DB_NOT_SET_UP,
      log: `database not set up: ${what} is missing (${e.code}). Apply the migrations.`,
    };
  }
  // Network errors (ECONNREFUSED, ENOTFOUND, ETIMEDOUT, ...) and Prisma's P1xxx connection errors.
  if (/^(E[A-Z]+|P1\d{3})$/.test(e.code)) {
    return { message: DB_UNREACHABLE, log: `database unreachable (${e.code})` };
  }
  return undefined;
}

export const pgAdapter = (connectionString: string) =>
  new PrismaPg(
    // Fail fast instead of hanging when the database is unreachable.
    { connectionString, connectionTimeoutMillis: 10_000 },
    { schema: DB_SCHEMA },
  );

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger('Database');

  constructor(config: AppConfig) {
    super({ adapter: pgAdapter(config.databaseUrl) });
  }

  /** Whether every migration of this build is applied. Throws when the database is unreachable. */
  async schemaStatus() {
    const history = `${DB_SCHEMA}._prisma_migrations`;
    const [{ found }] = await this.$queryRaw<{ found: boolean }[]>`
      SELECT to_regclass(${history}) IS NOT NULL AS found`;
    const applied = found
      ? (
          await this.$queryRaw<{ name: string }[]>`
            SELECT migration_name AS name FROM ${Prisma.raw(`"${DB_SCHEMA}"._prisma_migrations`)}
            WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`
        ).map((r) => r.name)
      : [];
    const pending = MIGRATIONS.filter((m) => !applied.includes(m));
    return { ready: found && !pending.length, pending };
  }

  /** Checked once at start, so a missing or shared database is reported plainly, not only as failing requests. */
  onApplicationBootstrap() {
    void this.startupCheck();
  }

  private async startupCheck() {
    try {
      const { ready, pending } = await this.schemaStatus();
      if (!ready) {
        this.log.error(
          `This database is not set up for BAR N BOX (${
            pending.length ? `migrations not applied: ${pending.join(', ')}` : 'no migration history'
          }). Requests that need it answer 503. Apply the migrations to the dedicated database (docs/DEPLOYMENT.md).`,
        );
      }
      const others = await this.$queryRaw<{ schema: string; tables: number }[]>`
        SELECT table_schema AS schema, count(*)::int AS tables
        FROM information_schema.tables
        WHERE table_schema NOT IN (${DB_SCHEMA}, 'information_schema') AND table_schema NOT LIKE 'pg\\_%'
        GROUP BY table_schema ORDER BY table_schema`;
      if (others.length) {
        this.log.warn(
          `This database also holds other apps' tables (${others
            .map((o) => `${o.schema}: ${o.tables}`)
            .join(', ')}). BAR N BOX must have a database of its own (docs/DEPLOYMENT.md).`,
        );
      }
    } catch (e) {
      const problem = databaseProblem(e);
      this.log.error(
        problem
          ? `${DB_UNREACHABLE} (${problem.log})`
          : `Database check failed: ${e instanceof Error ? e.name : typeof e}`,
      );
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/** Config, storage, and database access, available to every module. */
@Global()
@Module({
  providers: [AppConfig, PrismaService, StorageService],
  exports: [AppConfig, PrismaService, StorageService],
})
export class CoreModule {}
