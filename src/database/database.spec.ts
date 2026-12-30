import { Prisma } from '../generated/prisma/client.js';
import { AppConfig } from '../config.js';
import {
  connectionErrorTag,
  databaseProblem,
  DB_AUTH_FAILED,
  DB_NOT_SET_UP,
  DB_POOL_EXHAUSTED,
  DB_TIMEOUT,
  DB_UNREACHABLE,
  isTransientDatabaseError,
  POOL_CONFIG,
  PrismaService,
} from './prisma.service.js';

function prismaKnown(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('test error', {
    code,
    clientVersion: '7.10.1',
    meta,
  });
}

describe('databaseProblem, pool configuration & transient recovery', () => {
  it('maps missing table/column errors (P2021, P2022, and P2010 raw queries) to schema_not_ready', () => {
    expect(
      databaseProblem(
        prismaKnown('P2021', {
          driverAdapterError: { cause: { table: 'gym_billing.sheet_sync' } },
        }),
      ),
    ).toMatchObject({
      category: 'schema_not_ready',
      database: 'up',
      message: DB_NOT_SET_UP,
      log: 'database not set up: table gym_billing.sheet_sync is missing (P2021). Apply the migrations.',
      transient: false,
    });

    expect(
      databaseProblem(
        prismaKnown('P2010', {
          driverAdapterError: {
            cause: { kind: 'TableDoesNotExist', table: 'gym_billing.members' },
          },
        }),
      ),
    ).toMatchObject({
      category: 'schema_not_ready',
      database: 'up',
      message: DB_NOT_SET_UP,
      log: 'database not set up: table gym_billing.members is missing (P2010). Apply the migrations.',
      transient: false,
    });
  });

  it('classifies Prisma 7 DriverAdapterError shapes across ECONNRESET, pool exhaustion, timeouts, and auth errors', () => {
    // ECONNRESET wrapped by @prisma/adapter-pg as ConnectionClosed
    const econnresetRaw = prismaKnown('P2010', {
      driverAdapterError: { cause: { kind: 'ConnectionClosed' } },
    });
    expect(connectionErrorTag(econnresetRaw)).toBe('ECONNRESET');
    expect(isTransientDatabaseError(econnresetRaw)).toBe(true);
    expect(databaseProblem(econnresetRaw)).toMatchObject({
      category: 'database_unavailable',
      database: 'down',
      message: DB_UNREACHABLE,
      transient: true,
    });

    // Pool acquisition wait timeout and 53300 TooManyConnections
    expect(
      databaseProblem(new Error('timeout exceeded when trying to connect')),
    ).toMatchObject({
      category: 'pool_exhausted',
      database: 'down',
      message: DB_POOL_EXHAUSTED,
      log: 'database unreachable (pool wait timeout)',
      transient: true,
    });
    expect(
      databaseProblem(
        prismaKnown('P2037', {
          driverAdapterError: {
            cause: { kind: 'TooManyConnections', originalCode: '53300' },
          },
        }),
      ),
    ).toMatchObject({
      category: 'pool_exhausted',
      database: 'down',
      message: DB_POOL_EXHAUSTED,
      transient: true,
    });

    // Connect timeout & statement timeout
    expect(
      databaseProblem(
        new Error('Connection terminated due to connection timeout', {
          cause: new Error('timeout expired'),
        }),
      ),
    ).toMatchObject({
      category: 'connection_timeout',
      database: 'down',
      message: DB_TIMEOUT,
      log: 'database unreachable (connect timeout: timeout expired)',
      transient: true,
    });
    expect(connectionErrorTag(new Error('Query read timeout'))).toBe(
      'query read timeout',
    );
    expect(
      databaseProblem(
        prismaKnown('P2039', {
          driverAdapterError: {
            cause: { kind: 'postgres', originalCode: '57014' },
          },
        }),
      ),
    ).toMatchObject({
      category: 'connection_timeout',
      message: DB_TIMEOUT,
      transient: true,
    });

    // Connection terminated unexpectedly & PostgreSQL 57P01
    const terminated = new Error('Connection terminated unexpectedly');
    expect(isTransientDatabaseError(terminated)).toBe(true);
    expect(databaseProblem(terminated)).toMatchObject({
      category: 'database_unavailable',
      message: DB_UNREACHABLE,
      log: 'database unreachable (connection terminated)',
      transient: true,
    });
    const pgShutdown = prismaKnown('P2039', {
      driverAdapterError: { cause: { kind: 'postgres', originalCode: '57P01' } },
    });
    expect(isTransientDatabaseError(pgShutdown)).toBe(true);

    // Auth / credentials failures must NOT retry as transient
    const authFail = prismaKnown('P1000', {
      driverAdapterError: {
        cause: { kind: 'AuthenticationFailed', originalCode: '28P01' },
      },
    });
    expect(isTransientDatabaseError(authFail)).toBe(false);
    expect(databaseProblem(authFail)).toMatchObject({
      category: 'auth_failed',
      database: 'down',
      message: DB_AUTH_FAILED,
      transient: false,
    });

    // Network AggregateError
    const inner = Object.assign(new Error('connect ETIMEDOUT'), {
      code: 'ETIMEDOUT',
    });
    expect(databaseProblem(new AggregateError([inner], 'connect failed'))).toMatchObject({
      category: 'connection_timeout',
      message: DB_TIMEOUT,
      log: 'database unreachable (ETIMEDOUT)',
      transient: true,
    });

    // Non-transient constraint errors stay untouched
    expect(isTransientDatabaseError(prismaKnown('P2002'))).toBe(false);
    expect(databaseProblem(prismaKnown('P2002'))).toBeUndefined();
    expect(
      isTransientDatabaseError(
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      ),
    ).toBe(false);
  });

  it('configures keepalive bounded pool suitable for Neon -pooler without excessive churn or stale lifetimes', () => {
    expect(POOL_CONFIG.max).toBeLessThanOrEqual(10);
    expect(POOL_CONFIG.idleTimeoutMillis).toBeGreaterThanOrEqual(15_000);
    expect(POOL_CONFIG.idleTimeoutMillis).toBeLessThanOrEqual(60_000);
    expect(POOL_CONFIG.connectionTimeoutMillis).toBeGreaterThanOrEqual(10_000);
    expect(POOL_CONFIG.allowExitOnIdle).toBe(false);
    expect(POOL_CONFIG.keepAlive).toBe(true);
    expect(POOL_CONFIG.keepAliveInitialDelayMillis).toBeLessThanOrEqual(10_000);
    expect(POOL_CONFIG.maxLifetimeSeconds).toBeGreaterThan(0);
    expect(POOL_CONFIG.idleTimeoutMillis).toBeLessThan(
      POOL_CONFIG.maxLifetimeSeconds * 1000,
    );
    expect(POOL_CONFIG.query_timeout).toBeGreaterThan(0);
    expect(POOL_CONFIG.statement_timeout).toBeGreaterThan(0);
  });

  it('recovers reads from ECONNRESET, connection terminated, and pool wait timeout, then shuts down pool cleanly', async () => {
    const origUrl = process.env.DATABASE_URL;
    const origCors = process.env.CORS_ORIGINS;
    const origJwt = process.env.JWT_ACCESS_SECRET;
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.JWT_ACCESS_SECRET = 'test-secret-0123456789abcdef01234567';
    const prisma = new PrismaService(new AppConfig());
    const pool = (prisma as unknown as { pool: { ended: boolean } }).pool;

    try {
      expect(prisma.poolStats()).toEqual({
        totalCount: 0,
        idleCount: 0,
        waitingCount: 0,
      });

      // ECONNRESET -> Connection terminated unexpectedly -> success on attempt 3
      let calls = 0;
      const recovered = await prisma.withRetry(
        async () => {
          calls++;
          if (calls === 1) {
            throw prismaKnown('P2010', {
              driverAdapterError: { cause: { kind: 'ConnectionClosed' } },
            });
          }
          if (calls === 2) {
            throw new Error('Connection terminated unexpectedly');
          }
          return 'ok';
        },
        2,
        1,
      );
      expect(recovered).toBe('ok');
      expect(calls).toBe(3);

      // Pool acquisition timeout recovers on retry
      let poolCalls = 0;
      const poolOk = await prisma.withRetry(
        async () => {
          poolCalls++;
          if (poolCalls === 1) {
            throw new Error('timeout exceeded when trying to connect');
          }
          return 'pool-ok';
        },
        2,
        1,
      );
      expect(poolOk).toBe('pool-ok');
      expect(poolCalls).toBe(2);

      // Non-transient credential/constraint failure fails immediately on first call
      let nonTransientCalls = 0;
      await expect(
        prisma.withRetry(
          async () => {
            nonTransientCalls++;
            throw prismaKnown('P1000', {
              driverAdapterError: {
                cause: { kind: 'AuthenticationFailed', originalCode: '28P01' },
              },
            });
          },
          2,
          1,
        ),
      ).rejects.toThrow();
      expect(nonTransientCalls).toBe(1);

      // Idempotent shutdown marks shuttingDown and prevents retry loops during teardown.
      await Promise.all([prisma.onModuleDestroy(), prisma.onModuleDestroy()]);
      expect(prisma.isShuttingDown).toBe(true);
      let postShutdownCalls = 0;
      await expect(
        prisma.withRetry(
          async () => {
            postShutdownCalls++;
            throw new Error('Connection terminated unexpectedly');
          },
          2,
          1,
        ),
      ).rejects.toThrow();
      expect(postShutdownCalls).toBe(1);
    } finally {
      process.env.DATABASE_URL = origUrl;
      process.env.CORS_ORIGINS = origCors;
      process.env.JWT_ACCESS_SECRET = origJwt;
      await prisma.onModuleDestroy();
      expect(pool.ended).toBe(true);
    }
  });

  it('fails fast on schemaStatus({ retries: 0 }) when the database is unreachable', async () => {
    const origUrl = process.env.DATABASE_URL;
    const origCors = process.env.CORS_ORIGINS;
    const origJwt = process.env.JWT_ACCESS_SECRET;
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.JWT_ACCESS_SECRET = 'test-secret-0123456789abcdef01234567';
    const prisma = new PrismaService(new AppConfig());
    let calls = 0;
    prisma.$queryRaw = (() => {
      calls++;
      return Promise.reject(new Error('Connection terminated unexpectedly'));
    }) as unknown as PrismaService['$queryRaw'];
    try {
      await expect(prisma.schemaStatus({ retries: 0 })).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {
      process.env.DATABASE_URL = origUrl;
      process.env.CORS_ORIGINS = origCors;
      process.env.JWT_ACCESS_SECRET = origJwt;
      await prisma.onModuleDestroy();
    }
  });

  it('caches positive schema readiness while still probing DB liveness and never caches failures', async () => {
    const origUrl = process.env.DATABASE_URL;
    const origCors = process.env.CORS_ORIGINS;
    const origJwt = process.env.JWT_ACCESS_SECRET;
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.JWT_ACCESS_SECRET = 'test-secret-0123456789abcdef01234567';
    const prisma = new PrismaService(new AppConfig());
    const { MIGRATIONS } = await import('./prisma.service.js');
    let phase: 'ready' | 'missing' | 'no-table' | 'down' = 'ready';
    let calls = 0;
    const setMock = (fn: PrismaService['$queryRaw']) => {
      prisma.$queryRaw = fn;
    };
    const defaultMock = (async (strings: TemplateStringsArray) => {
      calls++;
      const sql = strings.join(' ');
      if (phase === 'down') {
        throw new Error('Connection terminated unexpectedly');
      }
      if (sql.includes('migration_name')) {
        if (phase === 'no-table') {
          throw prismaKnown('P2010', {
            driverAdapterError: {
              cause: {
                kind: 'TableDoesNotExist',
                table: 'gym_billing._prisma_migrations',
                originalCode: '42P01',
              },
            },
          });
        }
        return phase === 'ready' ? MIGRATIONS.map((name) => ({ name })) : [];
      }
      return [{ '?column?': 1 }];
    }) as unknown as PrismaService['$queryRaw'];
    setMock(defaultMock);
    try {
      // First check runs single-query migration verification (1 query instead of 2).
      expect(await prisma.schemaStatus({ retries: 0 })).toEqual({ ready: true, pending: [] });
      expect(calls).toBe(1);

      // Subsequent check within TTL only runs lightweight SELECT 1 (1 query).
      expect(await prisma.schemaStatus({ retries: 0 })).toEqual({ ready: true, pending: [] });
      expect(calls).toBe(2);

      // Concurrent cached SELECT 1 pings coalesce into a single query.
      let pingCalls = 0;
      let releasePing!: () => void;
      const pingGate = new Promise<void>((resolve) => {
        releasePing = resolve;
      });
      setMock((async () => {
        pingCalls++;
        await pingGate;
        return [{ '?column?': 1 }];
      }) as unknown as PrismaService['$queryRaw']);
      const ping1 = prisma.schemaStatus({ retries: 0 });
      const ping2 = prisma.schemaStatus({ retries: 0 });
      releasePing();
      expect(await Promise.all([ping1, ping2])).toEqual([
        { ready: true, pending: [] },
        { ready: true, pending: [] },
      ]);
      expect(pingCalls).toBe(1);
      setMock(defaultMock);

      // If DB drops, cache invalidates and error propagates immediately.
      phase = 'down';
      await expect(prisma.schemaStatus({ retries: 0 })).rejects.toThrow();
      expect(calls).toBe(3);

      // After recovery, unready schema (missing rows or missing table) is never cached.
      phase = 'missing';
      const unready1 = await prisma.schemaStatus({ retries: 0 });
      const unready2 = await prisma.schemaStatus({ retries: 0 });
      expect(unready1.ready).toBe(false);
      expect(unready2.ready).toBe(false);
      expect(calls).toBe(5);

      phase = 'no-table';
      const noTable1 = await prisma.schemaStatus({ retries: 0 });
      const noTable2 = await prisma.schemaStatus({ retries: 0 });
      expect(noTable1).toEqual({ ready: false, pending: MIGRATIONS });
      expect(noTable2).toEqual({ ready: false, pending: MIGRATIONS });
      expect(calls).toBe(7);

      // Concurrent startupCheck (retries: 2) and /health (retries: 0) coalesce onto ONE probe.
      let probeCalls = 0;
      let releaseProbe!: () => void;
      const probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      prisma.$queryRaw = (async (strings: TemplateStringsArray) => {
        probeCalls++;
        const sql = strings.join(' ');
        if (sql.includes('migration_name')) {
          await probeGate;
          return MIGRATIONS.map((name) => ({ name }));
        }
        return [{ '?column?': 1 }];
      }) as unknown as PrismaService['$queryRaw'];
      const p1 = prisma.schemaStatus({ retries: 2 });
      const p2 = prisma.schemaStatus({ retries: 0 });
      releaseProbe();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ ready: true, pending: [] });
      expect(r2).toEqual({ ready: true, pending: [] });
      expect(probeCalls).toBe(1);

      // When attempt #1 fails transiently, /health (retries: 0) fails fast while startupCheck retries.
      (prisma as unknown as { schemaReadyUntil: number }).schemaReadyUntil = 0;
      let retryProbeCalls = 0;
      let releaseFirstAttempt!: () => void;
      const firstAttemptGate = new Promise<void>((resolve) => {
        releaseFirstAttempt = resolve;
      });
      prisma.$queryRaw = (async (strings: TemplateStringsArray) => {
        retryProbeCalls++;
        const sql = strings.join(' ');
        if (sql.includes('migration_name') && retryProbeCalls === 1) {
          await firstAttemptGate;
          throw new Error('Connection terminated unexpectedly');
        }
        return MIGRATIONS.map((name) => ({ name }));
      }) as unknown as PrismaService['$queryRaw'];
      const startupCall = prisma.schemaStatus({ retries: 2, force: false });
      const healthCall = prisma.schemaStatus({ retries: 0 });
      releaseFirstAttempt();
      await expect(healthCall).rejects.toThrow('Connection terminated unexpectedly');
      expect(await startupCall).toEqual({ ready: true, pending: [] });
      expect(retryProbeCalls).toBe(2);
    } finally {
      process.env.DATABASE_URL = origUrl;
      process.env.CORS_ORIGINS = origCors;
      process.env.JWT_ACCESS_SECRET = origJwt;
      await prisma.onModuleDestroy();
    }
  });
});
