import { existsSync, readdirSync } from 'node:fs';
import {
  Global,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import pg from 'pg';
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
const TRANSIENT_TAGS = new Set([
  'connect timeout',
  'pool wait timeout',
  'query read timeout',
  'connection terminated',
  'connection error',
  'starting up',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);
const TRANSIENT_PRISMA_CODES = new Set(['P1001', 'P1017', 'P2024', 'P2028']);
const TRANSIENT_PG_CODES = new Set(['57P01', '57P02', '57P03']);
const RETRY_DELAY_MS = 250;

/**
 * Inspects PostgreSQL / pg-pool / Prisma errors (including nested `.cause` and `AggregateError`)
 * and returns a short, credential-free operator tag for logging, or undefined for non-connection errors.
 */
export function connectionErrorTag(e: unknown, depth = 0): string | undefined {
  if (!e || typeof e !== 'object' || depth > 4) return undefined;
  const err = e as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof err.code === 'string') {
    if (/^E[A-Z]+$/.test(err.code) || TRANSIENT_PG_CODES.has(err.code) || err.code === '57014') {
      return err.code;
    }
  }
  const causeTag = connectionErrorTag(err.cause, depth + 1);
  if (typeof err.message === 'string') {
    if (err.message.includes('timeout exceeded when trying to connect')) {
      return causeTag ? `pool wait timeout: ${causeTag}` : 'pool wait timeout';
    }
    if (
      err.message.includes('Connection terminated due to connection timeout') ||
      err.message.includes('connection timeout')
    ) {
      return causeTag ? `connect timeout: ${causeTag}` : 'connect timeout';
    }
    if (err.message.includes('Query read timeout')) {
      return 'query read timeout';
    }
    if (err.message.includes('timeout expired')) {
      return 'timeout expired';
    }
    if (err.message.includes('Connection terminated unexpectedly')) {
      return 'connection terminated';
    }
    if (err.message.includes('Client has encountered a connection error')) {
      return causeTag ? `connection error: ${causeTag}` : 'connection error';
    }
    if (err.message.includes('the database system is starting up')) {
      return 'starting up';
    }
  }
  if (causeTag) return causeTag;
  if (Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      const tag = connectionErrorTag(inner, depth + 1);
      if (tag) return tag;
    }
  }
  return undefined;
}

export function isTransientDatabaseError(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (TRANSIENT_PRISMA_CODES.has(e.code)) return true;
    const causeTag = connectionErrorTag(e.meta?.driverAdapterError);
    return !!causeTag && TRANSIENT_TAGS.has(causeTag.split(':')[0]);
  }
  const tag = connectionErrorTag(e);
  return !!tag && TRANSIENT_TAGS.has(tag.split(':')[0]);
}

export function databaseProblem(e: unknown) {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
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
    // Network errors (ECONNREFUSED, ENOTFOUND, ETIMEDOUT, ...) and Prisma's connection/pool/tx timeouts.
    if (/^(E[A-Z]+|P1\d{3}|P2024|P2028)$/.test(e.code)) {
      const causeTag = connectionErrorTag(e.meta?.driverAdapterError);
      return {
        message: DB_UNREACHABLE,
        log: causeTag
          ? `database unreachable (${e.code}: ${causeTag})`
          : `database unreachable (${e.code})`,
      };
    }
    return undefined;
  }
  const tag = connectionErrorTag(e);
  if (tag) {
    return { message: DB_UNREACHABLE, log: `database unreachable (${tag})` };
  }
  return undefined;
}

export const POOL_CONFIG = {
  max: Math.min(20, Math.max(2, Number(process.env.PG_POOL_MAX) || 5)),
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 65_000,
  maxLifetimeSeconds: 300,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  query_timeout: 15_000,
  statement_timeout: 15_000,
} as const;

export function createPgPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    ...POOL_CONFIG,
  });
}

export const pgAdapter = (connectionString: string) =>
  new PrismaPg(createPgPool(connectionString), {
    schema: DB_SCHEMA,
    disposeExternalPool: true,
  });

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger('Database');
  private readonly pool: pg.Pool;

  constructor(config: AppConfig) {
    const pool = createPgPool(config.databaseUrl);
    const logError = (source: string, err: unknown) => {
      const tag =
        connectionErrorTag(err) ??
        (err instanceof Error ? err.name : typeof err);
      this.log.warn(`${source}: ${tag}`);
    };
    const adapter = new PrismaPg(pool, {
      schema: DB_SCHEMA,
      disposeExternalPool: true,
      onPoolError: (err) => logError('Idle pool error', err),
      onConnectionError: (err) => logError('Pool connection error', err),
    });
    super({ adapter });
    this.pool = pool;
  }

  /**
   * Executes an idempotent read operation with a single bounded retry on transient
   * connection drops or handshake timeouts so brief Neon cold-start blips recover cleanly.
   */
  async withRetry<T>(
    fn: () => Promise<T>,
    maxRetries = 1,
    delayMs = RETRY_DELAY_MS,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (e) {
        if (attempt >= maxRetries || !isTransientDatabaseError(e)) {
          throw e;
        }
        attempt++;
        const tag = connectionErrorTag(e) ?? 'transient error';
        this.log.warn(`Retrying read after ${tag} (attempt ${attempt}/${maxRetries})`);
        await new Promise((r) => setTimeout(r, delayMs * attempt));
      }
    }
  }

  /** Whether every migration of this build is applied. Throws when the database is unreachable. */
  async schemaStatus() {
    return this.withRetry(async () => {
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
    });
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
    if (!this.pool.ended && !this.pool.ending) {
      await this.pool.end().catch(() => {});
    }
  }
}

/** Config, storage, and database access, available to every module. */
@Global()
@Module({
  providers: [AppConfig, PrismaService, StorageService],
  exports: [AppConfig, PrismaService, StorageService],
})
export class CoreModule {}
