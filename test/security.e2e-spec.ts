import { execFileSync } from 'node:child_process';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppConfig } from '../src/config.js';
import { AuthService, SESSION_RETENTION_MS } from '../src/auth/auth.service.js';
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
    expect(list.body.mixcaseWebfontEnabled).toBe(false);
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

  it('supports immediate re-login after logout and records both LOGOUT and LOGIN audit logs', async () => {
    const prevTrustProxy = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = '1';
    let freshApp: NestExpressApplication | undefined;
    try {
      freshApp = await createApp();
      const prisma = freshApp.get(PrismaService);
      const auth = freshApp.get(AuthService);
      const passwordHash = await auth.hashPassword(TEST_ADMIN.password);
      const adminUser = await prisma.adminUser.upsert({
        where: { email: TEST_ADMIN.email },
        create: {
          fullName: TEST_ADMIN.fullName,
          email: TEST_ADMIN.email,
          passwordHash,
          role: 'ADMIN',
          active: true,
        },
        update: { passwordHash, role: 'ADMIN', active: true },
      });
      const agent = client(freshApp);
      const ip = { ...CSRF, 'X-Forwarded-For': '203.0.113.90' };

      const first = await agent
        .post('/api/v1/auth/login')
        .set(ip)
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(200);
      await agent.get('/api/v1/auth/me').expect(200);
      await agent.post('/api/v1/auth/logout').set(ip).expect(200);
      const loggedOutMe = await agent.get('/api/v1/auth/me').expect(401);
      expect(loggedOutMe.body.hasRefresh).toBe(false);

      const second = await agent
        .post('/api/v1/auth/login')
        .set(ip)
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(200);
      expect(second.body.id).toBe(first.body.id);
      await agent.get('/api/v1/auth/me').expect(200);

      const recentLogs = await prisma.auditLog.findMany({
        where: { actorId: adminUser.id, action: { in: ['LOGIN', 'LOGOUT'] } },
        orderBy: { createdAt: 'desc' },
        take: 3,
      });
      expect(recentLogs.map((l) => l.action)).toContain('LOGIN');
      expect(recentLogs.map((l) => l.action)).toContain('LOGOUT');

      await agent.post('/api/v1/auth/logout').set(ip).expect(200);
    } finally {
      if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrustProxy;
      await freshApp?.close();
    }
  });

  it('recovers /auth/refresh from transient DB drop and never invalidates valid sessions during a temporary outage', async () => {
    const admin = await adminClient(app);
    const prisma = app.get(PrismaService);

    // 1) Transient DB termination on first session-lookup query recovers via withRetry without losing session
    let refreshLookups = 0;
    const origQueryRaw = prisma.$queryRaw.bind(prisma);
    const spyOnce = vi
      .spyOn(prisma, '$queryRaw')
      .mockImplementation(((...args: Parameters<PrismaService['$queryRaw']>) => {
        const sql = Array.isArray(args[0]) ? args[0].join(' ') : '';
        if (sql.includes('refresh_token_hash')) {
          refreshLookups++;
          if (refreshLookups === 1) {
            return Promise.reject(new Error('Connection terminated unexpectedly'));
          }
        }
        return origQueryRaw(...args);
      }) as PrismaService['$queryRaw']);
    try {
      await admin.post('/api/v1/auth/refresh').set(CSRF).expect(200);
      expect(refreshLookups).toBe(2);
    } finally {
      spyOnce.mockRestore();
    }

    // 2) Sustained temporary outage returns 503 WITHOUT clearing session cookies or revoking DB row
    const spyOutage = vi
      .spyOn(prisma, '$queryRaw')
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
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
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

  it('supports same-origin proxy cookies (SameSite=Lax, non-Partitioned) with strict forwarded Origin and CSRF checks', async () => {
    const prevSameSite = process.env.COOKIE_SAME_SITE;
    const prevSecure = process.env.COOKIE_SECURE;
    const prevPartitioned = process.env.COOKIE_PARTITIONED;
    const prevOrigins = process.env.CORS_ORIGINS;
    process.env.COOKIE_SAME_SITE = 'lax';
    process.env.COOKIE_SECURE = 'true';
    process.env.COOKIE_PARTITIONED = 'false';
    process.env.CORS_ORIGINS = 'https://gym-bill-reciept.vercel.app';
    let proxyApp: NestExpressApplication | undefined;
    try {
      proxyApp = await createApp();
      await adminClient(app);
      const trustedHeaders = {
        'x-csrf-protection': '1',
        origin: 'https://gym-bill-reciept.vercel.app',
      };

      // Untrusted forwarded Origin or missing CSRF header must be blocked with 403.
      await client(proxyApp)
        .post('/api/v1/auth/login')
        .set({ 'x-csrf-protection': '1', origin: 'https://evil.example' })
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(403);
      await client(proxyApp)
        .post('/api/v1/auth/login')
        .set({ origin: 'https://gym-bill-reciept.vercel.app' })
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(403);

      // Trusted forwarded Origin + CSRF succeeds and emits first-party Lax cookies (no Partitioned).
      const api = client(proxyApp);
      const loginRes = await api
        .post('/api/v1/auth/login')
        .set(trustedHeaders)
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(200);
      const loginCookies = loginRes.headers['set-cookie'] as unknown as string[];
      expect(loginCookies).toHaveLength(2);
      for (const c of loginCookies) {
        expect(c).toContain('HttpOnly');
        expect(c).toContain('Secure');
        expect(c).toContain('SameSite=Lax');
        expect(c).not.toContain('Partitioned');
        expect(c).not.toContain('Domain=');
      }

      // Refresh and logout with forwarded trusted Origin emit matching Lax cookies.
      const cookieHeader = loginCookies.map((c) => c.split(';')[0]).join('; ');
      const refreshRes = await client(proxyApp)
        .post('/api/v1/auth/refresh')
        .set({ ...trustedHeaders, Cookie: cookieHeader })
        .expect(200);
      const refreshedCookies = refreshRes.headers['set-cookie'] as unknown as string[];
      for (const c of refreshedCookies) {
        expect(c).toContain('SameSite=Lax');
        expect(c).not.toContain('Partitioned');
      }

      const refreshedHeader = refreshedCookies.map((c) => c.split(';')[0]).join('; ');
      const logoutRes = await client(proxyApp)
        .post('/api/v1/auth/logout')
        .set({ ...trustedHeaders, Cookie: refreshedHeader })
        .expect(200);
      const clearedCookies = logoutRes.headers['set-cookie'] as unknown as string[];
      for (const c of clearedCookies) {
        expect(c).toContain('SameSite=Lax');
        expect(c).not.toContain('Partitioned');
      }
    } finally {
      if (proxyApp) await proxyApp.close();
      if (prevSameSite === undefined) delete process.env.COOKIE_SAME_SITE;
      else process.env.COOKIE_SAME_SITE = prevSameSite;
      if (prevSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevSecure;
      if (prevPartitioned === undefined) delete process.env.COOKIE_PARTITIONED;
      else process.env.COOKIE_PARTITIONED = prevPartitioned;
      if (prevOrigins === undefined) delete process.env.CORS_ORIGINS;
      else process.env.CORS_ORIGINS = prevOrigins;
    }
  });

  it('seeds admins via scripts/seed-admin.mjs using email-only auth and strong password checks', async () => {
    const dbUrl = process.env.DATABASE_URL!;
    const runSeed = (envOverrides: Record<string, string>, args: string[] = []) => {
      try {
        const stdout = execFileSync(process.execPath, ['scripts/seed-admin.mjs', ...args], {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: dbUrl, ...envOverrides },
          encoding: 'utf8',
        });
        return { ok: true, output: stdout };
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string };
        return { ok: false, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
      }
    };

    // Missing ADMIN_EMAIL rejected cleanly.
    const missingEmail = runSeed({ ADMIN_EMAIL: '', ADMIN_PASSWORD: 'StrongPassword1!' });
    expect(missingEmail.ok).toBe(false);
    expect(missingEmail.output).toContain('ADMIN_EMAIL is required');

    // Weak password rejected cleanly (using --force so existing admin count doesn't short-circuit).
    const weakPw = runSeed(
      { ADMIN_EMAIL: 'Seed.Verify@Test.Local', ADMIN_PASSWORD: 'weakpassword' },
      ['--force'],
    );
    expect(weakPw.ok).toBe(false);
    expect(weakPw.output).toContain('uppercase, lowercase, and a number');

    const secretPw = 'SeedVerifyPass123!';
    const prisma = app.get(PrismaService);
    try {
      // Valid seed normalizes email to lowercase, creates ADMIN, and never prints secrets.
      const seeded = runSeed(
        {
          ADMIN_EMAIL: '  Seed.Verify@Test.Local  ',
          ADMIN_FULL_NAME: 'Seeded Admin',
          ADMIN_PASSWORD: secretPw,
        },
        ['--force'],
      );
      expect(seeded.ok).toBe(true);
      expect(seeded.output).toContain('Admin ready: seed.verify@test.local (ADMIN)');
      expect(seeded.output).not.toContain(secretPw);
      expect(seeded.output).not.toContain('$argon2id$');

      // Re-running without --force preserves existing credentials without overwriting.
      const skipped = runSeed({
        ADMIN_EMAIL: 'seed.verify@test.local',
        ADMIN_PASSWORD: 'DifferentPassword999!',
      });
      expect(skipped.ok).toBe(true);
      expect(skipped.output).toContain('Skipping without overwriting');

      // Seeded admin logs in cleanly using the original normalized email and password.
      await client(app)
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'seed.verify@test.local', password: secretPw })
        .expect(200);
    } finally {
      const created = await prisma.adminUser.findFirst({
        where: { email: 'seed.verify@test.local' },
        select: { id: true },
      });
      if (created) {
        await prisma.auditLog.deleteMany({ where: { actorId: created.id } });
        await prisma.adminSession.deleteMany({ where: { adminId: created.id } });
        await prisma.adminUser.delete({ where: { id: created.id } });
      }
    }
  });

  it('applies per-account login backoff across rotating IPs and records LOGIN_LOCKED_OUT without leaking unknown input', async () => {
    const prevTrustProxy = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = '1';
    let backoffApp: NestExpressApplication | undefined;
    try {
      backoffApp = await createApp();
      const prisma = backoffApp.get(PrismaService);
      const auth = backoffApp.get(AuthService);
      const api = client(backoffApp);

      // 5 wrong attempts return 401; 6th returns 429 with Retry-After and writes LOGIN_LOCKED_OUT.
      for (let i = 1; i <= 5; i++) {
        await api
          .post('/api/v1/auth/login')
          .set({ ...CSRF, 'X-Forwarded-For': `203.0.113.${i}` })
          .send({ email: TEST_ADMIN.email, password: 'WrongPassword1!' })
          .expect(401);
      }
      const lockedKnown = await api
        .post('/api/v1/auth/login')
        .set({ ...CSRF, 'X-Forwarded-For': '203.0.113.6' })
        .send({ email: TEST_ADMIN.email, password: 'WrongPassword1!' })
        .expect(429);
      expect(Number(lockedKnown.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Even the correct password is blocked while cooldown is active.
      await api
        .post('/api/v1/auth/login')
        .set({ ...CSRF, 'X-Forwarded-For': '203.0.113.7' })
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(429);

      // Unknown email follows the exact same 429 backoff without logging raw input text.
      const unknownEmail = 'secret-typo-not-an-account@test.local';
      for (let i = 1; i <= 5; i++) {
        await api
          .post('/api/v1/auth/login')
          .set({ ...CSRF, 'X-Forwarded-For': `203.0.113.${20 + i}` })
          .send({ email: unknownEmail, password: 'WrongPassword1!' })
          .expect(401);
      }
      const lockedUnknown = await api
        .post('/api/v1/auth/login')
        .set({ ...CSRF, 'X-Forwarded-For': '203.0.113.26' })
        .send({ email: unknownEmail, password: 'WrongPassword1!' })
        .expect(429);
      expect(Number(lockedUnknown.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      const lockLogs = await prisma.auditLog.findMany({
        where: { action: 'LOGIN_LOCKED_OUT' },
      });
      expect(lockLogs.length).toBeGreaterThanOrEqual(2);
      const serialized = JSON.stringify(lockLogs);
      expect(serialized).not.toContain(unknownEmail);
      expect(serialized).not.toContain('WrongPassword1!');

      // Reset clears backoff so valid login works cleanly again.
      auth.resetLoginBackoff();
      await api
        .post('/api/v1/auth/login')
        .set({ ...CSRF, 'X-Forwarded-For': '203.0.113.30' })
        .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password })
        .expect(200);

      await prisma.auditLog.deleteMany({ where: { action: 'LOGIN_LOCKED_OUT' } });
    } finally {
      if (backoffApp) await backoffApp.close();
      if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrustProxy;
    }
  });

  it('prunes only sessions expired or revoked more than 30 days ago', async () => {
    const prisma = app.get(PrismaService);
    const auth = app.get(AuthService);
    const adminRow = await prisma.adminUser.findFirstOrThrow({
      where: { email: TEST_ADMIN.email },
      select: { id: true },
    });

    const now = new Date();
    const oldDate = new Date(now.getTime() - SESSION_RETENTION_MS - 60_000);
    const recentDate = new Date(now.getTime() - SESSION_RETENTION_MS + 60 * 60_000);
    const futureDate = new Date(now.getTime() + 7 * 24 * 60 * 60_000);

    const makeSession = (tag: string, expiresAt: Date, revokedAt: Date | null) =>
      prisma.adminSession.create({
        data: {
          adminId: adminRow.id,
          refreshTokenHash: tag.padEnd(64, 'a'),
          expiresAt,
          revokedAt,
        },
        select: { id: true },
      });

    const oldExpired = await makeSession('old_exp_', oldDate, null);
    const oldRevoked = await makeSession('old_rev_', futureDate, oldDate);
    const recentExpired = await makeSession('rec_exp_', recentDate, null);
    const recentRevoked = await makeSession('rec_rev_', futureDate, recentDate);
    const active = await makeSession('act_ses_', futureDate, null);

    try {
      const pruned = await auth.pruneExpiredSessions(now);
      expect(pruned).toBeGreaterThanOrEqual(2);

      const remaining = await prisma.adminSession.findMany({
        where: {
          id: {
            in: [
              oldExpired.id,
              oldRevoked.id,
              recentExpired.id,
              recentRevoked.id,
              active.id,
            ],
          },
        },
        select: { id: true },
      });
      const ids = remaining.map((r) => r.id);
      expect(ids).not.toContain(oldExpired.id);
      expect(ids).not.toContain(oldRevoked.id);
      expect(ids).toContain(recentExpired.id);
      expect(ids).toContain(recentRevoked.id);
      expect(ids).toContain(active.id);
    } finally {
      await prisma.adminSession.deleteMany({
        where: {
          id: {
            in: [
              oldExpired.id,
              oldRevoked.id,
              recentExpired.id,
              recentRevoked.id,
              active.id,
            ],
          },
        },
      });
    }
  });

  it('separates liveness from readiness, fails fast on health probes, and returns safe X-Request-Id headers', async () => {
    const api = client(app);
    const prisma = app.get(PrismaService);

    // Generates safe correlation ID when absent, preserves valid one, replaces unsafe one.
    const generated = await api.get('/api/v1/health/live').expect(200, {
      status: 'ok',
      process: 'alive',
    });
    expect(generated.headers['x-request-id']).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    const echoed = await api
      .get('/api/v1/health/live')
      .set('X-Request-Id', 'req_trace.123-abc')
      .expect(200);
    expect(echoed.headers['x-request-id']).toBe('req_trace.123-abc');
    const replaced = await api
      .get('/api/v1/health/live')
      .set('X-Request-Id', 'bad id with spaces!')
      .expect(200);
    expect(replaced.headers['x-request-id']).not.toBe('bad id with spaces!');
    expect(replaced.headers['x-request-id']).toMatch(/^[A-Za-z0-9._-]{1,64}$/);

    // Liveness stays 200 even when database readiness fails; /health passes retries: 0.
    const schemaSpy = vi
      .spyOn(prisma, 'schemaStatus')
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    try {
      await api.get('/api/v1/health/live').expect(200);
      await api.get('/api/v1/health').expect(503);
      expect(schemaSpy).toHaveBeenCalledWith({ retries: 0 });
    } finally {
      schemaSpy.mockRestore();
    }

    // Readiness alias matches /api/v1/health and rejects with 503 when shutting down.
    await api.get('/api/v1/health/ready').expect(200, {
      status: 'ok',
      database: 'up',
      schema: 'ready',
    });
    const shutdownSpy = vi
      .spyOn(prisma, 'isShuttingDown', 'get')
      .mockReturnValue(true);
    try {
      const rShut = await api.get('/api/v1/health/ready').expect(503);
      expect(rShut.body).toMatchObject({
        status: 'error',
        database: 'down',
        reason: 'shutting_down',
      });
    } finally {
      shutdownSpy.mockRestore();
    }
  });

  it('maps uncaught Prisma constraint errors safely and hides internal error details on 500', async () => {
    const admin = await adminClient(app);
    const prisma = app.get(PrismaService);
    const secret = 'SENSITIVE_DB_DETAIL_DO_NOT_LEAK_999';

    // P2002 -> 409 without leaking secret message (target only catalogue query, not auth guard query)
    const origQueryRaw = prisma.$queryRaw.bind(prisma);
    const errorsToThrow = [
      new Prisma.PrismaClientKnownRequestError(secret, {
        code: 'P2002',
        clientVersion: '7.10.1',
      }),
      new Prisma.PrismaClientKnownRequestError(secret, {
        code: 'P2025',
        clientVersion: '7.10.1',
      }),
      new Prisma.PrismaClientKnownRequestError(secret, {
        code: 'P2003',
        clientVersion: '7.10.1',
      }),
      new Error(secret),
    ];
    let errorIdx = 0;
    const dupSpy = vi
      .spyOn(prisma, '$queryRaw')
      .mockImplementation(((
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = Array.isArray(strings) ? strings.join(' ') : '';
        if (sql.includes('plan_duration_value') && errorIdx < errorsToThrow.length) {
          return Promise.reject(errorsToThrow[errorIdx++]);
        }
        return origQueryRaw(strings, ...values);
      }) as typeof prisma.$queryRaw);
    try {
      const r409 = await admin.get('/api/v1/catalogue').expect(409);
      expect(JSON.stringify(r409.body)).not.toContain(secret);
      expect(r409.headers['x-request-id']).toMatch(/^[A-Za-z0-9._-]{1,64}$/);

      const r404 = await admin.get('/api/v1/catalogue').expect(404);
      expect(JSON.stringify(r404.body)).not.toContain(secret);

      const r400 = await admin.get('/api/v1/catalogue').expect(400);
      expect(JSON.stringify(r400.body)).not.toContain(secret);

      const r500 = await admin.get('/api/v1/catalogue').expect(500);
      expect(r500.body).toEqual({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(JSON.stringify(r500.body)).not.toContain(secret);
      expect(JSON.stringify(r500.body)).not.toContain('stack');
    } finally {
      dupSpy.mockRestore();
    }
  });
});
