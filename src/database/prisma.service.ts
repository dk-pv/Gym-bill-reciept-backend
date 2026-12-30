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
export const DB_POOL_EXHAUSTED =
  'Database connection pool is exhausted. Please try again in a moment.';
export const DB_TIMEOUT =
  'Database connection timed out. Please try again.';
export const DB_AUTH_FAILED =
  'Database authentication failed. Check database credentials and configuration.';

export type DatabaseErrorCategory =
  | 'schema_not_ready'
  | 'pool_exhausted'
  | 'connection_timeout'
  | 'auth_failed'
  | 'database_unavailable';

export interface DatabaseProblem {
  category: DatabaseErrorCategory;
  database: 'up' | 'down';
  message: string;
  log: string;
  transient: boolean;
}

const TRANSIENT_PG_CODES = new Set(['57P01', '57P02', '57P03']);
const RETRY_BASE_DELAY_MS = 200;

interface InspectResult {
  tag: string;
  category: DatabaseErrorCategory;
  transient: boolean;
  missingTarget?: string;
}

function inspectConnectionError(
  e: unknown,
  depth = 0,
): InspectResult | undefined {
  if (!e || typeof e !== 'object' || depth > 5) return undefined;
  const err = e as {
    code?: unknown;
    originalCode?: unknown;
    kind?: unknown;
    table?: unknown;
    column?: unknown;
    message?: unknown;
    originalMessage?: unknown;
    cause?: unknown;
    errors?: unknown;
    meta?: { driverAdapterError?: unknown };
  };

  // Prisma 7 DriverAdapterError inside meta.driverAdapterError (or direct .cause object)
  if (err.meta?.driverAdapterError) {
    const nested = inspectConnectionError(err.meta.driverAdapterError, depth + 1);
    if (nested) return nested;
  }

  // Adapter kind inspection
  if (typeof err.kind === 'string') {
    if (err.kind === 'TableDoesNotExist') {
      const target = typeof err.table === 'string' ? `table ${err.table}` : 'a table';
      return {
        tag: err.kind,
        category: 'schema_not_ready',
        transient: false,
        missingTarget: target,
      };
    }
    if (err.kind === 'ColumnNotFound') {
      const target = typeof err.column === 'string' ? `column ${err.column}` : 'a column';
      return {
        tag: err.kind,
        category: 'schema_not_ready',
        transient: false,
        missingTarget: target,
      };
    }
    if (err.kind === 'ConnectionClosed') {
      return { tag: 'ECONNRESET', category: 'database_unavailable', transient: true };
    }
    if (err.kind === 'SocketTimeout') {
      return { tag: 'ETIMEDOUT', category: 'connection_timeout', transient: true };
    }
    if (err.kind === 'TooManyConnections') {
      return { tag: '53300', category: 'pool_exhausted', transient: true };
    }
    if (err.kind === 'AuthenticationFailed' || err.kind === 'DatabaseAccessDenied') {
      return { tag: err.kind, category: 'auth_failed', transient: false };
    }
    if (err.kind === 'DatabaseDoesNotExist') {
      return { tag: '3D000', category: 'database_unavailable', transient: false };
    }
    if (err.kind === 'DatabaseNotReachable') {
      return { tag: 'DatabaseNotReachable', category: 'database_unavailable', transient: false };
    }
    if (err.kind === 'TlsConnectionError') {
      return { tag: 'TlsConnectionError', category: 'database_unavailable', transient: false };
    }
  }

  const code =
    typeof err.originalCode === 'string'
      ? err.originalCode
      : typeof err.code === 'string'
        ? err.code
        : undefined;

  if (code) {
    if (code === '42P01') {
      return {
        tag: '42P01',
        category: 'schema_not_ready',
        transient: false,
        missingTarget: typeof err.table === 'string' ? `table ${err.table}` : 'a table',
      };
    }
    if (code === '42703') {
      return {
        tag: '42703',
        category: 'schema_not_ready',
        transient: false,
        missingTarget: typeof err.column === 'string' ? `column ${err.column}` : 'a column',
      };
    }
    if (code === '53300') {
      return { tag: '53300', category: 'pool_exhausted', transient: true };
    }
    if (code === '57014') {
      return { tag: '57014', category: 'connection_timeout', transient: true };
    }
    if (code === '28P01' || code === '28000') {
      return { tag: code, category: 'auth_failed', transient: false };
    }
    if (code === '3D000') {
      return { tag: '3D000', category: 'database_unavailable', transient: false };
    }
    if (TRANSIENT_PG_CODES.has(code) || code.startsWith('08')) {
      return { tag: code, category: 'database_unavailable', transient: true };
    }
    if (code === 'ETIMEDOUT') {
      return { tag: 'ETIMEDOUT', category: 'connection_timeout', transient: true };
    }
    if (code === 'ECONNRESET' || code === 'EPIPE') {
      return { tag: code, category: 'database_unavailable', transient: true };
    }
    if (/^E[A-Z]+$/.test(code)) {
      return { tag: code, category: 'database_unavailable', transient: false };
    }
  }

  const causeInfo = inspectConnectionError(err.cause, depth + 1);
  const msg =
    typeof err.message === 'string'
      ? err.message
      : typeof err.originalMessage === 'string'
        ? err.originalMessage
        : undefined;

  if (msg) {
    if (msg.includes('timeout exceeded when trying to connect')) {
      return {
        tag: causeInfo ? `pool wait timeout: ${causeInfo.tag}` : 'pool wait timeout',
        category: 'pool_exhausted',
        transient: true,
      };
    }
    if (
      msg.includes('Connection terminated due to connection timeout') ||
      msg.includes('connection timeout')
    ) {
      return {
        tag: causeInfo ? `connect timeout: ${causeInfo.tag}` : 'connect timeout',
        category: 'connection_timeout',
        transient: true,
      };
    }
    if (msg.includes('Query read timeout')) {
      return { tag: 'query read timeout', category: 'connection_timeout', transient: true };
    }
    if (msg.includes('timeout expired')) {
      return { tag: 'timeout expired', category: 'connection_timeout', transient: true };
    }
    if (msg.includes('Connection terminated unexpectedly')) {
      return { tag: 'connection terminated', category: 'database_unavailable', transient: true };
    }
    if (msg.includes('Client has encountered a connection error')) {
      return {
        tag: causeInfo ? `connection error: ${causeInfo.tag}` : 'connection error',
        category: 'database_unavailable',
        transient: true,
      };
    }
    if (msg.includes('the database system is starting up')) {
      return { tag: 'starting up', category: 'database_unavailable', transient: true };
    }
  }

  if (causeInfo) return causeInfo;
  if (Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      const innerInfo = inspectConnectionError(inner, depth + 1);
      if (innerInfo) return innerInfo;
    }
  }
  return undefined;
}

/**
 * Inspects PostgreSQL / pg-pool / Prisma 7 errors (including nested `.cause`, `driverAdapterError`,
 * and `AggregateError`) and returns a short, credential-free operator tag for logging.
 */
export function connectionErrorTag(e: unknown): string | undefined {
  return inspectConnectionError(e)?.tag;
}

export function isTransientDatabaseError(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P1001' || e.code === 'P1017' || e.code === 'P2024' || e.code === 'P2028') {
      return true;
    }
    return inspectConnectionError(e)?.transient ?? false;
  }
  return inspectConnectionError(e)?.transient ?? false;
}

function problemForCategory(
  category: DatabaseErrorCategory,
  log: string,
  transient: boolean,
): DatabaseProblem {
  const map: Record<DatabaseErrorCategory, { database: 'up' | 'down'; message: string }> = {
    schema_not_ready: { database: 'up', message: DB_NOT_SET_UP },
    pool_exhausted: { database: 'down', message: DB_POOL_EXHAUSTED },
    connection_timeout: { database: 'down', message: DB_TIMEOUT },
    auth_failed: { database: 'down', message: DB_AUTH_FAILED },
    database_unavailable: { database: 'down', message: DB_UNREACHABLE },
  };
  return { category, ...map[category], log, transient };
}

export function databaseProblem(e: unknown): DatabaseProblem | undefined {
  const nested = inspectConnectionError(e);
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2021' || e.code === 'P2022') {
      const adapterCause = (
        e.meta?.driverAdapterError as
          | { cause?: { table?: string; column?: string } }
          | undefined
      )?.cause;
      const what =
        nested?.missingTarget ??
        (adapterCause?.table
          ? `table ${adapterCause.table}`
          : adapterCause?.column
            ? `column ${adapterCause.column}`
            : 'a table or column');
      return problemForCategory(
        'schema_not_ready',
        `database not set up: ${what} is missing (${e.code}). Apply the migrations.`,
        false,
      );
    }
    if (nested?.category === 'schema_not_ready') {
      const what = nested.missingTarget ?? 'a table or column';
      return problemForCategory(
        'schema_not_ready',
        `database not set up: ${what} is missing (${e.code}). Apply the migrations.`,
        false,
      );
    }
    if (e.code === 'P1000') {
      return problemForCategory('auth_failed', 'database unreachable (P1000: auth failed)', false);
    }
    if (e.code === 'P2024' || e.code === 'P2037') {
      return problemForCategory(
        'pool_exhausted',
        nested ? `database unreachable (${e.code}: ${nested.tag})` : `database unreachable (${e.code})`,
        true,
      );
    }
    if (e.code === 'P1002' || e.code === 'P1008' || e.code === 'P2028') {
      return problemForCategory(
        'connection_timeout',
        nested ? `database unreachable (${e.code}: ${nested.tag})` : `database unreachable (${e.code})`,
        true,
      );
    }
    if (/^(E[A-Z]+|P1\d{3})$/.test(e.code)) {
      const category = nested?.category ?? 'database_unavailable';
      const transient = nested?.transient ?? (e.code === 'P1001' || e.code === 'P1017');
      return problemForCategory(
        category,
        nested ? `database unreachable (${e.code}: ${nested.tag})` : `database unreachable (${e.code})`,
        transient,
      );
    }
    // P2010 / P2039 wrap PostgreSQL driver / adapter errors via meta.driverAdapterError
    if (nested) {
      return problemForCategory(
        nested.category,
        `database unreachable (${e.code}: ${nested.tag})`,
        nested.transient,
      );
    }
    return undefined;
  }
  if (nested) {
    if (nested.category === 'schema_not_ready') {
      return problemForCategory(
        'schema_not_ready',
        `database not set up: ${nested.missingTarget ?? 'a table or column'} is missing (${nested.tag}). Apply the migrations.`,
        false,
      );
    }
    return problemForCategory(
      nested.category,
      `database unreachable (${nested.tag})`,
      nested.transient,
    );
  }
  return undefined;
}

export const POOL_CONFIG = {
  max: Math.min(20, Math.max(2, Number(process.env.PG_POOL_MAX) || 5)),
  // 15 s covers Neon serverless cold wake-up + TLS verify-full + SCRAM handshake.
  connectionTimeoutMillis: 15_000,
  // 60 s keeps warm TLS/SCRAM sockets alive across normal user pauses (Neon -pooler
  // allows 901 backend connections with server tcp_keepalives_idle=60s, while client TCP
  // keepalive probes start at 5 s and maxLifetimeSeconds=180 recycles older sockets).
  // Scales back to 0 sockets (default min=0) after 60 s idle so Neon can auto-suspend.
  idleTimeoutMillis: 60_000,
  maxLifetimeSeconds: 180,
  allowExitOnIdle: false,
  keepAlive: true,
  keepAliveInitialDelayMillis: 5_000,
  query_timeout: 20_000,
  statement_timeout: 20_000,
} as const;

export function createPgPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    ...POOL_CONFIG,
  });
}

const SCHEMA_READY_TTL_MS = 60_000;

function isMissingMigrationHistoryError(e: unknown): boolean {
  const info = inspectConnectionError(e);
  if (
    info?.category === 'schema_not_ready' &&
    info.tag === 'TableDoesNotExist'
  ) {
    return true;
  }
  if (info?.tag === '42P01') return true;
  const err = e as {
    code?: unknown;
    originalCode?: unknown;
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  } | null;
  const code =
    typeof err?.originalCode === 'string'
      ? err.originalCode
      : typeof err?.meta?.driverAdapterError?.cause?.originalCode === 'string'
        ? err.meta.driverAdapterError.cause.originalCode
        : typeof err?.code === 'string'
          ? err.code
          : undefined;
  // 3F000 = invalid_schema_name when the target schema has not been created yet.
  return code === '3F000';
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger('Database');
  private readonly pool: pg.Pool;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private schemaReadyUntil = 0;
  private schemaPingInFlight: Promise<void> | null = null;
  private schemaProbeInFlight: Promise<{ ready: boolean; pending: string[] }> | null = null;

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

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

  poolStats() {
    return {
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
    };
  }

  /**
   * Executes an idempotent read operation with bounded jittered retries on transient
   * connection drops, pool wait timeouts, or handshake timeouts.
   */
  async withRetry<T>(
    fn: () => Promise<T>,
    maxRetries = 2,
    delayMs = RETRY_BASE_DELAY_MS,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (e) {
        if (
          this.shuttingDown ||
          attempt >= maxRetries ||
          !isTransientDatabaseError(e)
        ) {
          throw e;
        }
        attempt++;
        const tag = connectionErrorTag(e) ?? 'transient error';
        this.log.warn(`Retrying read after ${tag} (attempt ${attempt}/${maxRetries})`);
        const jitter = delayMs > 0 ? Math.floor(Math.random() * 50) : 0;
        await new Promise((r) => setTimeout(r, delayMs * attempt + jitter));
      }
    }
  }

  private async querySchemaReadiness(
    source: 'health' | 'startup' | 'other',
  ): Promise<{ ready: boolean; pending: string[] }> {
    const probeStart = performance.now();
    let applied: string[];
    let found = true;
    try {
      applied = (
        await this.$queryRaw<{ name: string }[]>`
          SELECT migration_name AS name FROM ${Prisma.raw(`"${DB_SCHEMA}"._prisma_migrations`)}
          WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`
      ).map((r) => r.name);
    } catch (e) {
      if (!isMissingMigrationHistoryError(e)) {
        this.schemaReadyUntil = 0;
        throw e;
      }
      found = false;
      applied = [];
    }
    const pending = MIGRATIONS.filter((m) => !applied.includes(m));
    const ready = found && !pending.length;
    this.schemaReadyUntil = ready ? Date.now() + SCHEMA_READY_TTL_MS : 0;
    if (process.env.NODE_ENV !== 'production') {
      const probeMs = performance.now() - probeStart;
      if (probeMs >= 250) {
        const p = this.poolStats();
        this.log.debug(
          `schemaStatus full=${probeMs.toFixed(1)}ms source=${source} ready=${ready} pool=${p.totalCount}/${p.idleCount}/${p.waitingCount}`,
        );
      }
    }
    return { ready, pending };
  }

  private runSchemaPingOnce(
    source: 'health' | 'startup' | 'other',
  ): Promise<void> {
    if (this.schemaPingInFlight) {
      const joinStart = performance.now();
      return this.schemaPingInFlight.then(() => {
        if (process.env.NODE_ENV !== 'production') {
          const waitMs = performance.now() - joinStart;
          if (waitMs >= 250) {
            const p = this.poolStats();
            this.log.debug(
              `schemaStatus ping=${waitMs.toFixed(1)}ms source=${source} coalesced=true pool=${p.totalCount}/${p.idleCount}/${p.waitingCount}`,
            );
          }
        }
      });
    }
    const pingStart = performance.now();
    const run = this.$queryRaw`SELECT 1`
      .then(() => {
        if (process.env.NODE_ENV !== 'production') {
          const pingMs = performance.now() - pingStart;
          if (pingMs >= 250) {
            const p = this.poolStats();
            this.log.debug(
              `schemaStatus ping=${pingMs.toFixed(1)}ms source=${source} coalesced=false pool=${p.totalCount}/${p.idleCount}/${p.waitingCount}`,
            );
          }
        }
      })
      .catch((e) => {
        this.schemaReadyUntil = 0;
        throw e;
      })
      .finally(() => {
        if (this.schemaPingInFlight === run) {
          this.schemaPingInFlight = null;
        }
      });
    this.schemaPingInFlight = run;
    return run;
  }

  private runSchemaProbeOnce(
    source: 'health' | 'startup' | 'other',
  ): Promise<{ ready: boolean; pending: string[] }> {
    if (this.schemaProbeInFlight) {
      const joinStart = performance.now();
      return this.schemaProbeInFlight.then((result) => {
        if (process.env.NODE_ENV !== 'production') {
          const waitMs = performance.now() - joinStart;
          if (waitMs >= 250) {
            const p = this.poolStats();
            this.log.debug(
              `schemaStatus full=${waitMs.toFixed(1)}ms source=${source} coalesced=true ready=${result.ready} pool=${p.totalCount}/${p.idleCount}/${p.waitingCount}`,
            );
          }
        }
        return result;
      });
    }

    const run = this.querySchemaReadiness(source)
      .catch((err) => {
        this.schemaReadyUntil = 0;
        throw err;
      })
      .finally(() => {
        if (this.schemaProbeInFlight === run) {
          this.schemaProbeInFlight = null;
        }
      });

    this.schemaProbeInFlight = run;
    return run;
  }

  /**
   * Whether every migration of this build is applied. Throws when the database is unreachable.
   * When schema was recently verified ready (within 60s), verifies live DB connectivity with
   * a lightweight `SELECT 1` instead of scanning `_prisma_migrations`. Never caches failures
   * or unready states. Coalesces concurrent single-attempt probes across startupCheck and
   * health checks while keeping retry backoff loops outside the shared in-flight promise so
   * `retries: 0` health probes still fail fast.
   */
  async schemaStatus(options: { retries?: number; force?: boolean } = {}) {
    const retries = options.retries ?? 2;
    const force = options.force ?? false;
    const source: 'health' | 'startup' | 'other' = force
      ? 'other'
      : retries === 0
        ? 'health'
        : 'startup';

    if (!force && Date.now() < this.schemaReadyUntil) {
      await this.withRetry(() => this.runSchemaPingOnce(source), retries);
      return { ready: true, pending: [] as string[] };
    }

    if (force) {
      return this.withRetry(() => this.querySchemaReadiness(source), retries);
    }

    return this.withRetry(() => this.runSchemaProbeOnce(source), retries);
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
      } else {
        this.log.log('Database schema ready');
      }
      const others = await this.withRetry(() =>
        this.$queryRaw<{ schema: string; tables: number }[]>`
          SELECT table_schema AS schema, count(*)::int AS tables
          FROM information_schema.tables
          WHERE table_schema NOT IN (${DB_SCHEMA}, 'information_schema') AND table_schema NOT LIKE 'pg\\_%'
          GROUP BY table_schema ORDER BY table_schema`,
      );
      if (others.length) {
        this.log.warn(
          `This database also holds other apps' tables (${others
            .map((o) => `${o.schema}: ${o.tables}`)
            .join(', ')}). BAR N BOX must have a database of its own (docs/DEPLOYMENT.md).`,
        );
      }
    } catch (e) {
      const problem = databaseProblem(e);
      const code =
        e instanceof Prisma.PrismaClientKnownRequestError ? ` (${e.code})` : '';
      this.log.error(
        problem
          ? `${problem.message} (${problem.log})`
          : `Database check failed: ${e instanceof Error ? e.name : typeof e}${code}`,
      );
    }
  }

  onModuleDestroy(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      try {
        await this.$disconnect();
      } catch (e) {
        const tag = connectionErrorTag(e) ?? (e instanceof Error ? e.name : typeof e);
        this.log.warn(`Prisma disconnect warning: ${tag}`);
      }
      if (!this.pool.ended && !this.pool.ending) {
        try {
          await this.pool.end();
        } catch (e) {
          const tag = connectionErrorTag(e) ?? (e instanceof Error ? e.name : typeof e);
          this.log.warn(`Pool close warning: ${tag}`);
        }
      }
    })();
    return this.shutdownPromise;
  }
}

/** Config, storage, and database access, available to every module. */
@Global()
@Module({
  providers: [AppConfig, PrismaService, StorageService],
  exports: [AppConfig, PrismaService, StorageService],
})
export class CoreModule {}
