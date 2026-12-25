import { ValidationPipe } from '@nestjs/common';
import type { NestApplicationOptions } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppConfig } from './config.js';
import {
  CSRF_HEADER,
  QuietErrorsFilter,
  REQUEST_ID_HEADER,
  requestCorrelationMiddleware,
} from './common/http.js';

/** Pass to NestFactory.create: configureApp registers only the body parsers the API needs. */
export const APP_OPTIONS: NestApplicationOptions = { bodyParser: false };

/** Largest accepted JSON body; a 50-line receipt is about 5 KB. */
export const JSON_LIMIT = '64kb';
/** Largest accepted image upload (validated strictly by byte header + sharp). */
export const LOGO_LIMIT = '512kb';
export const LOGO_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/octet-stream',
];

/** HTTP setup shared by main.ts and the e2e tests, so tests exercise the real stack. */
export function configureApp(
  app: NestExpressApplication,
  options: { enableShutdownHooks?: boolean } = {},
) {
  const config = app.get(AppConfig);
  app.setGlobalPrefix('api/v1');
  app.set('trust proxy', config.trustProxy);
  app.use(requestCorrelationMiddleware);
  app.use(cookieParser());
  // Apply CORS and security headers before host validation so browser responses (including
  // preflights and 421/4xx errors) still carry CORS headers for approved origins only.
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      // Allow missing Origin (health checks, server-to-server, curl); reject untrusted origins
      // cleanly so no Access-Control-* headers are emitted for unapproved domains.
      if (!origin) return callback(null, true);
      return callback(null, config.isAllowedOrigin(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Idempotency-Key',
      CSRF_HEADER,
      REQUEST_ID_HEADER,
    ],
    exposedHeaders: ['Content-Disposition', 'X-Request-Id'],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });
  app.use(helmet());
  // Refuse requests for any other host name (DNS rebinding: a website pointing its own
  // domain at 127.0.0.1 would otherwise be "same-origin" with the API and read receipts).
  app.use(
    (
      req: { headers: { host?: string } },
      res: { status(code: number): { json(body: unknown): void } },
      next: () => void,
    ) => {
      const host = (req.headers.host ?? '')
        .replace(/:\d+$/, '')
        .replace(/^\[|\]$/g, '')
        .toLowerCase();
      if (config.allowedHosts.includes(host)) return next();
      res.status(421).json({ statusCode: 421, message: 'Unknown host' });
    },
  );
  // JSON everywhere, raw bytes only for logo images; no form-encoded bodies.
  app.useBodyParser('json', { limit: JSON_LIMIT });
  app.useBodyParser('raw', { type: LOGO_TYPES, limit: LOGO_LIMIT });
  // Responses carry member data; never let browsers or proxies cache them.
  app.use(
    (
      _req: unknown,
      res: { setHeader(k: string, v: string): void },
      next: () => void,
    ) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
  );
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new QuietErrorsFilter(app.getHttpAdapter()));
  if (options.enableShutdownHooks !== false) {
    app.enableShutdownHooks();
  }
  return config;
}
