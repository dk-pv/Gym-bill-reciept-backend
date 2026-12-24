import { execFileSync } from 'node:child_process';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppConfig } from '../src/config.js';
import {
  DB_AUTH_FAILED,
  DB_POOL_EXHAUSTED,
  DB_TIMEOUT,
  PrismaService,
} from '../src/database/prisma.service.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { RATE_LIMIT } from '../src/app.module.js';
import { adminClient, client, createApp, CSRF, TEST_ADMIN } from './helpers.js';

const item = { name: 'Security test item', price: '10' };

describe('Security without login (e2e)', () => {
  // A fresh app per test: rate-limit counters live in the app instance.
  let app: NestExpressApplication;
  beforeEach(async () => (app = await createApp()));
  afterEach(() => app.close());

  it('requires authentication across application routes while keeping health/login protected properly', async () => {
    const api = client(app);
    await api.get('/api/v1/health').expect(200);
    await api.get('/api/v1/catalogue').expect(401);
    await api.get('/api/v1/plans').expect(401);
    await api.get('/api/v1/settings').expect(401);
    await api.get('/api/v1/receipts').expect(401);
    await api.get('/api/v1/billing/members?q=ab').expect(401);
    await api.post('/api/v1/billing/members').set(CSRF).send({ name: 'X' }).expect(401);
    await api.post('/api/v1/receipts/quote').set(CSRF).send({ items: [] }).expect(401);
    await api.get('/api/v1/staff/dashboard').expect(401);
    await api.get('/api/v1/admin/staff').expect(401);
    await api.get('/api/v1/admin/audit').expect(401);
    await api.get('/api/v1/admin/receipts').expect(401);
    await api.get('/api/v1/admin/dashboard').expect(401);
    await api.post('/api/v1/auth/login').set(CSRF).send({}).expect(400);
    await api.post('/api/v1/auth/refresh').set(CSRF).send({}).expect(401);
    await api.get('/api/v1/auth/me').expect(401);
  });

  it('blocks state-changing requests without the CSRF header or from another origin', async () => {
    const api = client(app);
    await api.post('/api/v1/catalogue').send(item).expect(403);
    await api
      .post('/api/v1/catalogue')
      .set({ ...CSRF, origin: 'https://evil.example' })
      .send(item)
      .expect(403);
  });

  it('answers CORS preflights only for the configured frontend origin', async () => {
    const api = client(app);
    const ok = await api
      .options('/api/v1/receipts')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,idempotency-key,x-csrf-protection');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe(
      'http://localhost:3000',
    );
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await api
      .options('/api/v1/receipts')
      .set('Origin', 'https://evil-preview.vercel.app')
      .set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    expect(evil.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('normalizes comma-separated CORS_ORIGINS case-insensitively and blocks untrusted preview origins', async () => {
    const prevOrigins = process.env.CORS_ORIGINS;
    process.env.CORS_ORIGINS =
      ' https://gym-bill-reciept.vercel.app/ , https://admin.example.com ';
    let corsApp: NestExpressApplication | undefined;
    try {
      corsApp = await createApp();
      const api = client(corsApp);
      const preflight = await api
        .options('/api/v1/receipts')
        .set('Origin', 'https://GYM-BILL-RECIEPT.vercel.app')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,idempotency-key,x-csrf-protection')
        .expect(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(
        'https://GYM-BILL-RECIEPT.vercel.app',
      );
      expect(preflight.headers['access-control-allow-credentials']).toBe('true');

      const preview = await api
        .options('/api/v1/receipts')
        .set('Origin', 'https://gym-bill-reciept-git-preview.vercel.app')
        .set('Access-Control-Request-Method', 'POST');
      expect(preview.headers['access-control-allow-origin']).toBeUndefined();
      expect(preview.headers['access-control-allow-credentials']).toBeUndefined();

      const unauthPost = await api
        .post('/api/v1/receipts')
        .set('Origin', 'https://gym-bill-reciept.vercel.app')
        .set('Content-Type', 'application/json')
        .set('Idempotency-Key', 'cors-check-12345')
        .set('x-csrf-protection', '1')
        .send({})
        .expect(401);
      expect(unauthPost.headers['access-control-allow-origin']).toBe(
        'https://gym-bill-reciept.vercel.app',
      );
      expect(unauthPost.headers['access-control-allow-credentials']).toBe('true');
    } finally {
      if (corsApp) await corsApp.close();
      if (prevOrigins === undefined) delete process.env.CORS_ORIGINS;
      else process.env.CORS_ORIGINS = prevOrigins;
    }
  });

  it('rejects unexpected body fields', async () => {
    const admin = await adminClient(app);
    await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ ...item, id: '00000000-0000-4000-8000-000000000000' })
      .expect(400);
  });

  it('accepts only JSON bodies, up to 64 KB', async () => {
    const api = await adminClient(app);
    const big = await api
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ ...item, description: 'x'.repeat(70_000) })
      .expect(413);
    expect(big.body).toEqual({
      statusCode: 413,
      message: 'request entity too large',
    });
    // Form posts are not parsed at all, so they fail validation.
    await api
      .post('/api/v1/catalogue')
      .set(CSRF)
      .type('form')
      .send('name=Form+item&price=10')
      .expect(400);
    // An image body sent to a JSON endpoint is rejected too.
    await api
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(Buffer.from('not json'))
      .expect(400);
  });

  it('rate-limits each client, but never the health check', async () => {
    const api = client(app);
    for (let i = 0; i < RATE_LIMIT; i++) {
      await api.get('/api/v1/catalogue').expect(401);
    }
    await api.get('/api/v1/catalogue').expect(429);
    await api.get('/api/v1/health').expect(200);
  });

  it('refuses requests addressed to any other host name (DNS rebinding)', async () => {
    const api = client(app);
    await api.get('/api/v1/receipts').set('Host', 'localhost:4000').expect(401);
    await api.get('/api/v1/receipts').set('Host', '127.0.0.1').expect(401);
    const evil = await api
      .get('/api/v1/receipts')
      .set('Host', 'rebind.evil.example:4000')
      .expect(421);
    expect(JSON.stringify(evil.body)).not.toContain('receiptNumber');
  });

  it('listens on this PC only unless HOST is set, and keeps API docs off by default', () => {
    const config = app.get(AppConfig);
    expect(process.env.HOST).toBeUndefined();
    expect(config.host).toBe('127.0.0.1');
    expect(config.swaggerEnabled).toBe(false);
  });

  it('serves only the installed receipt fonts, loadable by the web app', async () => {
    const api = client(app);
    const list = await api.get('/api/v1/fonts').expect(200);
    expect(list.body.mixcaseInstalled).toBe(false); // the licensed file is not in the repo
    const font = await api.get('/api/v1/fonts/noto-sans').expect(200);
    expect(font.headers['content-type']).toBe('font/ttf');
    expect(font.headers['cross-origin-resource-policy']).toBe('cross-origin');
    await api.get('/api/v1/fonts/mixcase').expect(404);
    await api.get('/api/v1/fonts/..%2F..%2F.env').expect(404);
  });

  it('refuses to migrate a database that holds other apps\' tables', async () => {
    const prisma = app.get(PrismaService);
    const guard = () =>
      execFileSync(process.execPath, ['scripts/check-dedicated-db.mjs'], {
        env: process.env,
        stdio: 'pipe',
      }).toString();
    expect(guard()).toContain('OK to migrate');
    await prisma.$executeRawUnsafe('CREATE TABLE public.crm_customers (id int)');
    try {
      expect(guard).toThrow(/Refusing to migrate.*public: 1/s);
    } finally {
      await prisma.$executeRawUnsafe('DROP TABLE public.crm_customers');
    }

    // A database that cannot store Tamil or Malayalam is refused too.
    await prisma.$executeRawUnsafe(
      `CREATE DATABASE latin1_db ENCODING 'WIN1252' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`,
    );
    try {
      const url = new URL(process.env.DATABASE_URL_UNPOOLED!);
      url.pathname = '/latin1_db';
      expect(() =>
        execFileSync(process.execPath, ['scripts/check-dedicated-db.mjs'], {
          env: { ...process.env, DATABASE_URL_UNPOOLED: url.toString() },
          stdio: 'pipe',
        }),
      ).toThrow(/uses WIN1252/);
    } finally {
      await prisma.$executeRawUnsafe('DROP DATABASE latin1_db');
    }
  });

  it('sends security headers and never lets API responses be cached', async () => {
    const admin = await adminClient(app);
    const res = await admin.get('/api/v1/catalogue').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('recovers /auth/refresh from transient DB drop and never invalidates valid sessions during a temporary outage', async () => {
    const admin = await adminClient(app);
    const prisma = app.get(PrismaService);

    // 1) Transient DB termination on first lookup recovers via withRetry without losing session
    const spyOnce = vi
      .spyOn(prisma.adminSession, 'findUnique')
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    try {
      await admin.post('/api/v1/auth/refresh').set(CSRF).expect(200);
      expect(spyOnce).toHaveBeenCalledTimes(2);
    } finally {
      spyOnce.mockRestore();
    }

    // 2) Sustained temporary outage returns 503 WITHOUT clearing session cookies or revoking DB row
    const spyOutage = vi
      .spyOn(prisma.adminSession, 'findUnique')
      .mockRejectedValue(new Error('Connection terminated unexpectedly'));
    let outageRes;
    try {
      outageRes = await admin.post('/api/v1/auth/refresh').set(CSRF).expect(503);
    } finally {
      spyOutage.mockRestore();
    }
    expect(outageRes.headers['set-cookie']).toBeUndefined();

    // 3) Once database recovers, the SAME session cookie still refreshes cleanly (200)
    await admin.post('/api/v1/auth/refresh').set(CSRF).expect(200);
    await admin.get('/api/v1/auth/me').expect(200);
  });

  it('prevents concurrent refresh race self-revocation while still blocking delayed token replay', async () => {
    const admin = await adminClient(app);
    const prisma = app.get(PrismaService);

    // Send two simultaneous refresh requests carrying the same current cookie jar
    const [r1, r2] = await Promise.all([
      admin.post('/api/v1/auth/refresh').set(CSRF),
      admin.post('/api/v1/auth/refresh').set(CSRF),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 401]);

    // The active session must still be intact and usable
    await admin.get('/api/v1/auth/me').expect(200);

    // Rotate once cleanly while saving the previous refresh cookie before rotation
    const preRotate = await admin.post('/api/v1/auth/refresh').set(CSRF).expect(200);
    const staleCookies = (preRotate.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    await admin.post('/api/v1/auth/refresh').set(CSRF).expect(200);

    // Move lastUsedAt beyond the 2s race window so replaying the old refresh token must revoke
    const active = await prisma.adminSession.findFirstOrThrow({
      where: { revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    await prisma.adminSession.update({
      where: { id: active.id },
      data: { lastUsedAt: new Date(Date.now() - 5_000) },
    });

    const replay = client(app);
    await replay
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', staleCookies)
      .expect(401);

    const revoked = await prisma.adminSession.findUniqueOrThrow({
      where: { id: active.id },
    });
    expect(revoked.revokedAt).not.toBeNull();
    await admin.get('/api/v1/auth/me').expect(401);
  });

  it('distinguishes pool exhaustion, connection timeout, and auth failure on /api/v1/health', async () => {
    const api = client(app);
    const prisma = app.get(PrismaService);

    const poolSpy = vi
      .spyOn(prisma, 'schemaStatus')
      .mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'))
      .mockRejectedValueOnce(new Error('Connection terminated due to connection timeout'))
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('auth failed', {
          code: 'P1000',
          clientVersion: '7.10.1',
          meta: {
            driverAdapterError: {
              cause: { kind: 'AuthenticationFailed', originalCode: '28P01' },
            },
          },
        }),
      );

    try {
      const rPool = await api.get('/api/v1/health').expect(503);
      expect(rPool.body).toMatchObject({
        database: 'down',
        reason: 'pool_exhausted',
        category: 'Connection pool exhausted',
        message: DB_POOL_EXHAUSTED,
      });

      const rTimeout = await api.get('/api/v1/health').expect(503);
      expect(rTimeout.body).toMatchObject({
        database: 'down',
        reason: 'connection_timeout',
        category: 'Connection timeout',
        message: DB_TIMEOUT,
      });

      const rAuth = await api.get('/api/v1/health').expect(503);
      expect(rAuth.body).toMatchObject({
        database: 'down',
        reason: 'auth_failed',
        category: 'Database authentication failed',
        message: DB_AUTH_FAILED,
      });
    } finally {
      poolSpy.mockRestore();
    }
  });

  it('sets and clears HttpOnly, Secure, SameSite=None, Partitioned cookies for cross-site production config', async () => {
    const prevSameSite = process.env.COOKIE_SAME_SITE;
    const prevSecure = process.env.COOKIE_SECURE;
    const prevPartitioned = process.env.COOKIE_PARTITIONED;
    process.env.COOKIE_SAME_SITE = 'none';
    process.env.COOKIE_SECURE = 'true';
    delete process.env.COOKIE_PARTITIONED;
    let prodApp: NestExpressApplication | undefined;
    try {
      prodApp = await createApp();
      // Ensure the test admin account exists via the normal login helper first.
      await adminClient(app);
      const api = client(prodApp);
      const loginRes = await api
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ identifier: TEST_ADMIN.username, password: TEST_ADMIN.password })
        .expect(200);
      const loginCookies = loginRes.headers['set-cookie'] as unknown as string[];
      expect(loginCookies).toHaveLength(2);
      for (const c of loginCookies) {
        expect(c).toContain('HttpOnly');
        expect(c).toContain('Secure');
        expect(c).toContain('SameSite=None');
        expect(c).toContain('Partitioned');
        expect(c).not.toContain('Domain=');
      }
      expect(loginCookies.find((c) => c.startsWith('bnb_access='))).toContain(
        'Path=/api/v1;',
      );
      expect(loginCookies.find((c) => c.startsWith('bnb_refresh='))).toContain(
        'Path=/api/v1/auth;',
      );

      // Clear-cookie on failed refresh must send identical attributes so browsers delete them.
      const clearRes = await client(prodApp)
        .post('/api/v1/auth/refresh')
        .set(CSRF)
        .expect(401);
      const clearedCookies = clearRes.headers['set-cookie'] as unknown as string[];
      expect(clearedCookies).toHaveLength(2);
      for (const c of clearedCookies) {
        expect(c).toContain('HttpOnly');
        expect(c).toContain('Secure');
        expect(c).toContain('SameSite=None');
        expect(c).toContain('Partitioned');
        expect(c).not.toContain('Domain=');
      }
    } finally {
      if (prodApp) await prodApp.close();
      if (prevSameSite === undefined) delete process.env.COOKIE_SAME_SITE;
      else process.env.COOKIE_SAME_SITE = prevSameSite;
      if (prevSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevSecure;
      if (prevPartitioned === undefined) delete process.env.COOKIE_PARTITIONED;
      else process.env.COOKIE_PARTITIONED = prevPartitioned;
    }
  });
});
