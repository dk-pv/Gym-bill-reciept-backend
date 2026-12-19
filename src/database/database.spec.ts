import { Prisma } from '../generated/prisma/client.js';
import {
  connectionErrorTag,
  databaseProblem,
  DB_NOT_SET_UP,
  DB_UNREACHABLE,
  isTransientDatabaseError,
  POOL_CONFIG,
  PrismaService,
} from './prisma.service.js';
import { AppConfig } from '../config.js';

function prismaKnown(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('test error', {
    code,
    clientVersion: '7.10.1',
    meta,
  });
}

describe('databaseProblem & pool diagnostics', () => {
  it('maps missing table/column errors to DB_NOT_SET_UP', () => {
    const problem = databaseProblem(
      prismaKnown('P2021', {
        driverAdapterError: { cause: { table: 'gym_billing.sheet_sync' } },
      }),
    );
    expect(problem).toEqual({
      message: DB_NOT_SET_UP,
      log: 'database not set up: table gym_billing.sheet_sync is missing (P2021). Apply the migrations.',
    });
  });

  it('maps Prisma pool and transaction timeout codes (P2024, P2028) to DB_UNREACHABLE', () => {
    expect(databaseProblem(prismaKnown('P2024'))).toEqual({
      message: DB_UNREACHABLE,
      log: 'database unreachable (P2024)',
    });
    expect(databaseProblem(prismaKnown('P2028'))).toEqual({
      message: DB_UNREACHABLE,
      log: 'database unreachable (P2028)',
    });
  });

  it('distinguishes handshake timeout, pool wait timeout, and cause codes safely', () => {
    expect(
      databaseProblem(
        new Error('Connection terminated due to connection timeout', {
          cause: new Error('timeout expired'),
        }),
      ),
    ).toEqual({
      message: DB_UNREACHABLE,
      log: 'database unreachable (connect timeout: timeout expired)',
    });
    expect(
      databaseProblem(new Error('timeout exceeded when trying to connect')),
    ).toEqual({
      message: DB_UNREACHABLE,
      log: 'database unreachable (pool wait timeout)',
    });
    expect(
      databaseProblem(new Error('Connection terminated unexpectedly')),
    ).toEqual({
      message: DB_UNREACHABLE,
      log: 'database unreachable (connection terminated)',
    });
    const inner = Object.assign(new Error('connect ETIMEDOUT'), {
      code: 'ETIMEDOUT',
    });
    expect(databaseProblem(new AggregateError([inner], 'connect failed'))).toEqual(
      {
        message: DB_UNREACHABLE,
        log: 'database unreachable (ETIMEDOUT)',
      },
    );
    expect(connectionErrorTag(new Error('Query read timeout'))).toBe(
      'query read timeout',
    );
  });

  it('identifies transient connection failures without flagging permanent or constraint errors', () => {
    expect(
      isTransientDatabaseError(
        new Error('Connection terminated due to connection timeout'),
      ),
    ).toBe(true);
    expect(
      isTransientDatabaseError(new Error('Connection terminated unexpectedly')),
    ).toBe(true);
    expect(
      isTransientDatabaseError(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      ),
    ).toBe(false);
    expect(isTransientDatabaseError(prismaKnown('P2002'))).toBe(false);
    expect(isTransientDatabaseError(prismaKnown('P2021'))).toBe(false);
  });

  it('configures bounded shared pool defaults for Neon and Render', () => {
    expect(POOL_CONFIG.max).toBeLessThanOrEqual(10);
    expect(POOL_CONFIG.idleTimeoutMillis).toBeGreaterThan(60_000);
    expect(POOL_CONFIG.keepAlive).toBe(true);
    expect(POOL_CONFIG.query_timeout).toBeGreaterThan(0);
    expect(POOL_CONFIG.statement_timeout).toBeGreaterThan(0);
  });

  it('retries a transient read failure once and shuts down cleanly', async () => {
    const origUrl = process.env.DATABASE_URL;
    const origCors = process.env.CORS_ORIGINS;
    const origJwt = process.env.JWT_ACCESS_SECRET;
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.JWT_ACCESS_SECRET = 'test-secret-0123456789abcdef';
    const prisma = new PrismaService(new AppConfig());
    try {
      let calls = 0;
      const result = await prisma.withRetry(async () => {
        calls++;
        if (calls === 1) {
          throw new Error('Connection terminated due to connection timeout');
        }
        return 'ok';
      }, 1, 1);
      expect(result).toBe('ok');
      expect(calls).toBe(2);

      let nonTransientCalls = 0;
      await expect(
        prisma.withRetry(async () => {
          nonTransientCalls++;
          throw prismaKnown('P2002');
        }, 1, 1),
      ).rejects.toThrow();
      expect(nonTransientCalls).toBe(1);
    } finally {
      process.env.DATABASE_URL = origUrl;
      process.env.CORS_ORIGINS = origCors;
      process.env.JWT_ACCESS_SECRET = origJwt;
      await prisma.onModuleDestroy();
    }
  });
});
