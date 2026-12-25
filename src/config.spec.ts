import { AppConfig } from './config.js';

const ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'CORS_ORIGINS',
  'PORT',
  'TRUST_PROXY',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'JWT_ACCESS_TTL_SECONDS',
  'JWT_REFRESH_TTL_SECONDS',
] as const;

describe('AppConfig validation', () => {
  const snapshot: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) snapshot[k] = process.env[k];
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    delete process.env.PORT;
    delete process.env.TRUST_PROXY;
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
    delete process.env.JWT_ACCESS_TTL_SECONDS;
    delete process.env.JWT_REFRESH_TTL_SECONDS;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (snapshot[k] === undefined) delete process.env[k];
      else process.env[k] = snapshot[k];
    }
  });

  it('uses safe defaults in test mode', () => {
    process.env.NODE_ENV = 'test';
    const cfg = new AppConfig();
    expect(cfg.port).toBe(4000);
    expect(cfg.trustProxy).toBe(0);
    expect(cfg.accessTtlSeconds).toBe(900);
    expect(cfg.refreshTtlSeconds).toBe(604_800);
    expect(cfg.jwtAccessSecret.length).toBeGreaterThanOrEqual(32);
    expect(cfg.jwtRefreshSecret.length).toBeGreaterThanOrEqual(32);
  });

  it('enforces minimum 32-char JWT secrets outside test mode without leaking values', () => {
    process.env.NODE_ENV = 'production';
    const shortSecret = 'too-short-secret-value';
    process.env.JWT_ACCESS_SECRET = shortSecret;
    let accessError = '';
    try {
      new AppConfig();
    } catch (e) {
      accessError = e instanceof Error ? e.message : String(e);
    }
    expect(accessError).toContain('JWT_ACCESS_SECRET must be at least 32 characters');
    expect(accessError).not.toContain(shortSecret);

    const strongAccess = 'a'.repeat(32);
    process.env.JWT_ACCESS_SECRET = strongAccess;
    const okCfg = new AppConfig();
    expect(okCfg.jwtAccessSecret).toBe(strongAccess);
    expect(okCfg.jwtRefreshSecret).not.toBe(strongAccess);

    const shortRefresh = 'short-refresh-secret';
    process.env.JWT_REFRESH_SECRET = shortRefresh;
    let refreshError = '';
    try {
      new AppConfig();
    } catch (e) {
      refreshError = e instanceof Error ? e.message : String(e);
    }
    expect(refreshError).toContain('JWT_REFRESH_SECRET must be at least 32 characters');
    expect(refreshError).not.toContain(shortRefresh);

    process.env.JWT_REFRESH_SECRET = 'b'.repeat(32);
    expect(new AppConfig().jwtRefreshSecret).toBe('b'.repeat(32));
  });

  it('validates TRUST_PROXY, PORT, and JWT TTL env vars as bounded integers', () => {
    process.env.NODE_ENV = 'test';
    process.env.TRUST_PROXY = '2';
    process.env.PORT = '8080';
    process.env.JWT_ACCESS_TTL_SECONDS = '600';
    process.env.JWT_REFRESH_TTL_SECONDS = '86400';
    const valid = new AppConfig();
    expect(valid.trustProxy).toBe(2);
    expect(valid.port).toBe(8080);
    expect(valid.accessTtlSeconds).toBe(600);
    expect(valid.refreshTtlSeconds).toBe(86_400);

    for (const bad of ['true', '-1', '1.5', '11', 'abc']) {
      process.env.TRUST_PROXY = bad;
      expect(() => new AppConfig()).toThrow('TRUST_PROXY must be an integer between 0 and 10');
    }
    process.env.TRUST_PROXY = '0';

    for (const badPort of ['0', '70000', 'abc']) {
      process.env.PORT = badPort;
      expect(() => new AppConfig()).toThrow('PORT must be an integer between 1 and 65535');
    }
    process.env.PORT = '4000';

    process.env.JWT_ACCESS_TTL_SECONDS = '10';
    expect(() => new AppConfig()).toThrow('JWT_ACCESS_TTL_SECONDS must be an integer');
    process.env.JWT_ACCESS_TTL_SECONDS = '900';

    process.env.JWT_REFRESH_TTL_SECONDS = '100';
    expect(() => new AppConfig()).toThrow('JWT_REFRESH_TTL_SECONDS must be an integer');
  });
});
