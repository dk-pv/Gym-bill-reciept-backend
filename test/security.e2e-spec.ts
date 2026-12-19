import { execFileSync } from 'node:child_process';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppConfig } from '../src/config.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RATE_LIMIT } from '../src/app.module.js';
import { adminClient, client, createApp, CSRF } from './helpers.js';

const item = { name: 'Security test item', price: '10' };

describe('Security without login (e2e)', () => {
  // A fresh app per test: rate-limit counters live in the app instance.
  let app: NestExpressApplication;
  beforeEach(async () => (app = await createApp()));
  afterEach(() => app.close());

  it('serves the receipt workflow with no login, and protects admin auth endpoints', async () => {
    const api = client(app);
    await api.get('/api/v1/catalogue').expect(200);
    await api.get('/api/v1/receipts').expect(200);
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
      .set('Access-Control-Request-Method', 'POST');
    expect(ok.headers['access-control-allow-origin']).toBe(
      'http://localhost:3000',
    );
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await api
      .options('/api/v1/receipts')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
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
      await api.get('/api/v1/catalogue').expect(200);
    }
    await api.get('/api/v1/catalogue').expect(429);
    await api.get('/api/v1/health').expect(200);
  });

  it('refuses requests addressed to any other host name (DNS rebinding)', async () => {
    const api = client(app);
    await api.get('/api/v1/receipts').set('Host', 'localhost:4000').expect(200);
    await api.get('/api/v1/receipts').set('Host', '127.0.0.1').expect(200);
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
    const res = await client(app).get('/api/v1/catalogue').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
