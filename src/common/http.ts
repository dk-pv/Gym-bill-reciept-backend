import { randomUUID } from 'node:crypto';
import {
  type ArgumentsHost,
  CanActivate,
  Catch,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { AppConfig } from '../config.js';
import { databaseProblem } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';

export const CSRF_HEADER = 'x-csrf-protection';
export const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SLOW_REQUEST_MS = 1_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HTTP_LOG = new Logger('HTTP');

export type RequestWithId = Request & { requestId?: string };

/**
 * Assigns a safe correlation ID to every request/response and logs only errors
 * (status >= 400) or slow requests (>= 1s) without query strings, bodies, cookies,
 * Authorization headers, or personal data.
 */
export function requestCorrelationMiddleware(
  req: RequestWithId,
  res: Response,
  next: NextFunction,
) {
  const incoming = req.get(REQUEST_ID_HEADER)?.trim();
  const requestId =
    incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const status = res.statusCode;
    const route =
      (req as { route?: { path?: string } }).route?.path ??
      req.path ??
      '(unknown)';
    if (status >= 500) {
      HTTP_LOG.error(
        `[${requestId}] ${req.method} ${route} -> ${status} (${durationMs.toFixed(1)}ms)`,
      );
    } else if (status >= 400 && !route.endsWith('/health')) {
      HTTP_LOG.warn(
        `[${requestId}] ${req.method} ${route} -> ${status} (${durationMs.toFixed(1)}ms)`,
      );
    } else if (durationMs >= SLOW_REQUEST_MS) {
      HTTP_LOG.warn(
        `[${requestId}] slow ${req.method} ${route} -> ${status} (${durationMs.toFixed(1)}ms)`,
      );
    }
  });

  next();
}

/**
 * Cross-site request defence. Requests that change data must carry the custom
 * `x-csrf-protection: 1` header (HTML forms cannot send one, and cross-origin
 * scripts trigger a CORS preflight that only configured `CORS_ORIGINS` pass),
 * and any browser-sent `Origin` must match the exact allowlist.
 * Works alongside `AdminAuthGuard` (HttpOnly JWT session cookies and RBAC).
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method)) return true;
    if (req.get(CSRF_HEADER) !== '1') {
      throw new ForbiddenException(`Missing ${CSRF_HEADER} header`);
    }
    const origin = req.get('origin');
    if (origin && !this.config.isAllowedOrigin(origin)) {
      throw new ForbiddenException('Origin not allowed');
    }
    return true;
  }
}

/**
 * An error, described for the log without its message: Prisma and PostgreSQL messages can quote
 * the values being written (member names, phone numbers). Keeps the type, the error code and
 * where in this app's code it was thrown.
 */
export function describeError(e: unknown): string {
  const err = e as { name?: unknown; code?: unknown; stack?: unknown } | null;
  const name = typeof err?.name === 'string' ? err.name : typeof e;
  const code = typeof err?.code === 'string' ? ` ${err.code}` : '';
  const at =
    typeof err?.stack === 'string'
      ? err.stack
          .split('\n')
          .filter((l) => /^\s+at /.test(l) && !l.includes('node_modules') && !l.includes('node:'))
          .slice(0, 3)
          .map((l) => l.trim())
      : [];
  return `${name}${code}${at.length ? ` (${at.join(' <- ')})` : ''}`;
}

/**
 * Unexpected errors: a log line without personal data, and for the client a plain 500, a safe
 * mapped status for uncaught Prisma constraint errors, or a 503 that says what to fix when the
 * database is unreachable or not set up (tables missing).
 */
@Catch()
export class QuietErrorsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('Errors');

  override catch(e: unknown, host: ArgumentsHost) {
    if (e instanceof HttpException) return super.catch(e, host);
    // The route pattern, never the URL: a search query can hold a member's name.
    const req = host
      .switchToHttp()
      .getRequest<{ method?: string; route?: { path?: string }; requestId?: string }>();
    const reqPrefix = req.requestId ? `[${req.requestId}] ` : '';

    if (e instanceof Prisma.PrismaClientKnownRequestError) {
      if (e.code === 'P2002') {
        this.log.warn(`${reqPrefix}${req.method} ${req.route?.path ?? '(no route)'} conflict (P2002)`);
        return super.catch(
          new HttpException(
            { statusCode: 409, message: 'A record with these details already exists.' },
            409,
          ),
          host,
        );
      }
      if (e.code === 'P2025') {
        this.log.warn(`${reqPrefix}${req.method} ${req.route?.path ?? '(no route)'} not found (P2025)`);
        return super.catch(
          new HttpException({ statusCode: 404, message: 'Record not found.' }, 404),
          host,
        );
      }
      if (e.code === 'P2003') {
        this.log.warn(`${reqPrefix}${req.method} ${req.route?.path ?? '(no route)'} reference error (P2003)`);
        return super.catch(
          new HttpException(
            { statusCode: 400, message: 'Referenced record is invalid or still in use.' },
            400,
          ),
          host,
        );
      }
    }

    const problem = databaseProblem(e);
    this.log.error(
      `${reqPrefix}${req.method} ${req.route?.path ?? '(no route)'} failed: ${problem?.log ?? describeError(e)}`,
    );
    super.catch(
      problem
        ? new HttpException({ statusCode: 503, message: problem.message }, 503)
        : new HttpException({ statusCode: 500, message: 'Internal server error' }, 500),
      host,
    );
  }
}
