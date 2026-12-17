import { Injectable } from '@nestjs/common';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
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
  readonly port = Number(process.env.PORT ?? 4000);
  /**
   * Interface to listen on. Phase 1 has no login, so the default is this PC only;
   * set HOST=0.0.0.0 only behind an approved access-control layer (docs/DEPLOYMENT.md).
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
  /** Exact browser origins allowed to call the API. */
  readonly corsOrigins = list(required('CORS_ORIGINS')).map((o) =>
    o.replace(/\/$/, ''),
  );
  /** Number of reverse-proxy hops in front of the API (for client IPs and rate limits). */
  readonly trustProxy = Number(process.env.TRUST_PROXY ?? 0);
  /** API docs at /api/docs, only when asked for: they map every open route. */
  readonly swaggerEnabled = process.env.SWAGGER_ENABLED === 'true';
  /** Google Sheets receipt history (docs/GOOGLE-SHEETS.md). Both or neither. */
  readonly googleSheetId = process.env.GOOGLE_SHEETS_ID?.trim() || undefined;
  readonly googleSheetTab = process.env.GOOGLE_SHEETS_TAB?.trim() || 'Receipts';
  /** Path to the service account's JSON key, kept outside the project folder. */
  readonly googleKeyFile =
    process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE?.trim() || undefined;

  constructor() {
    if (this.corsOrigins.includes('*')) {
      throw new Error(
        'CORS_ORIGINS must list exact origins; "*" would let any website write receipts',
      );
    }
  }
}
