import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';

const MIN_JWT_SECRET_LENGTH = 32;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function parseIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const list = (value: string) =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

/** All runtime settings, read and validated once at startup. */
@Injectable()
export class AppConfig {
  readonly isProduction = process.env.NODE_ENV === 'production';
  readonly isTest = process.env.NODE_ENV === 'test';
  readonly port = parseIntEnv('PORT', 4000, 1, 65_535);
  /**
   * Interface to listen on.
   * Keep HOST=0.0.0.0 on Render behind authenticated APIs and CORS/CSRF checks (docs/DEPLOYMENT.md).
   */
  readonly host = process.env.HOST?.trim() || '127.0.0.1';
  /**
   * Host names the API answers to. Anything else is refused, so a website that points
   * its own domain at 127.0.0.1 (DNS rebinding) cannot read receipts.
   * On Render, RENDER_EXTERNAL_HOSTNAME is allowed automatically unless ALLOWED_HOSTS overrides it.
   */
  readonly allowedHosts = list(
    process.env.ALLOWED_HOSTS?.trim() ||
      ['localhost', '127.0.0.1', process.env.RENDER_EXTERNAL_HOSTNAME?.trim()]
        .filter(Boolean)
        .join(','),
  ).map((h) => h.toLowerCase());
  /** Pooled Neon endpoint; migrations use DATABASE_URL_UNPOOLED via prisma.config.ts. */
  readonly databaseUrl = required('DATABASE_URL');
  /** Exact browser origins allowed to call the API (trimmed, trailing-slash stripped, lowercased). */
  readonly corsOrigins = list(required('CORS_ORIGINS')).map((o) =>
    o.replace(/\/+$/, '').toLowerCase(),
  );

  /** Strict RFC 6454 exact origin check (scheme + host + optional port). Never allows wildcards. */
  isAllowedOrigin(origin: string): boolean {
    const normalized = origin.trim().replace(/\/+$/, '').toLowerCase();
    return this.corsOrigins.includes(normalized);
  }
  /** Number of reverse-proxy hops in front of the API (for client IPs and rate limits). */
  readonly trustProxy = parseIntEnv('TRUST_PROXY', 0, 0, 10);
  /** API docs at /api/docs, only when asked for: they map every open route. */
  readonly swaggerEnabled = process.env.SWAGGER_ENABLED === 'true';

  /** JWT signing secret for admin access tokens. Required (32+ chars) outside test mode. */
  readonly jwtAccessSecret =
    process.env.JWT_ACCESS_SECRET?.trim() ||
    (this.isTest
      ? 'test-only-jwt-access-secret-not-for-production'
      : required('JWT_ACCESS_SECRET'));
  /** Separate refresh-token signing secret, or HMAC-derived from JWT_ACCESS_SECRET. */
  readonly jwtRefreshSecret =
    process.env.JWT_REFRESH_SECRET?.trim() ||
    createHmac('sha256', this.jwtAccessSecret)
      .update('bnb-admin-refresh-v1')
      .digest('hex');
  readonly accessTtlSeconds = parseIntEnv(
    'JWT_ACCESS_TTL_SECONDS',
    900,
    60,
    86_400,
  );
  readonly refreshTtlSeconds = parseIntEnv(
    'JWT_REFRESH_TTL_SECONDS',
    60 * 60 * 24 * 7,
    300,
    60 * 60 * 24 * 30,
  );

  /** HttpOnly cookie flags: cross-site Vercel -> Render requires SameSite=None; Secure in production. */
  readonly cookieSecure = process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === 'true'
    : this.isProduction;
  readonly cookieSameSite = ((): 'lax' | 'strict' | 'none' => {
    const raw = process.env.COOKIE_SAME_SITE?.trim().toLowerCase();
    if (raw === 'lax' || raw === 'strict' || raw === 'none') return raw;
    return this.isProduction ? 'none' : 'lax';
  })();
  /**
   * CHIPS (`Partitioned`) helps Chromium browsers (including Edge InPrivate) isolate and
   * send cross-site `SameSite=None; Secure` cookies. Safari/Firefox strict modes still
   * require same-origin (Next.js rewrite proxy) or same-site custom domains.
   */
  readonly cookiePartitioned = process.env.COOKIE_PARTITIONED
    ? process.env.COOKIE_PARTITIONED === 'true'
    : this.cookieSameSite === 'none' && this.cookieSecure;

  /** Optional S3-compatible object storage (Cloudflare R2 / AWS S3). */
  readonly objectStorageEndpoint =
    process.env.OBJECT_STORAGE_ENDPOINT?.trim().replace(/\/$/, '') || undefined;
  readonly objectStorageRegion =
    process.env.OBJECT_STORAGE_REGION?.trim() || 'auto';
  readonly objectStorageBucket =
    process.env.OBJECT_STORAGE_BUCKET?.trim() || undefined;
  readonly objectStorageAccessKeyId =
    process.env.OBJECT_STORAGE_ACCESS_KEY_ID?.trim() || undefined;
  readonly objectStorageSecretAccessKey =
    process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY?.trim() || undefined;
  readonly objectStoragePublicUrl =
    process.env.OBJECT_STORAGE_PUBLIC_URL?.trim().replace(/\/$/, '') || undefined;

  constructor() {
    if (this.corsOrigins.includes('*')) {
      throw new Error(
        'CORS_ORIGINS must list exact origins; "*" would let any website write receipts',
      );
    }
    if (!this.isTest && this.jwtAccessSecret.length < MIN_JWT_SECRET_LENGTH) {
      throw new Error(
        `JWT_ACCESS_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters long`,
      );
    }
    const explicitRefresh = process.env.JWT_REFRESH_SECRET?.trim();
    if (
      !this.isTest &&
      explicitRefresh &&
      explicitRefresh.length < MIN_JWT_SECRET_LENGTH
    ) {
      throw new Error(
        `JWT_REFRESH_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters long`,
      );
    }
  }
}
