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
import type { Request } from 'express';
import { AppConfig } from '../config.js';
import { databaseProblem } from '../database/prisma.service.js';

export const CSRF_HEADER = 'x-csrf-protection';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request defence. Phase 1 has no login, so any web page open in the front
 * desk browser could otherwise send write requests to the API. Requests that change data
 * must carry a custom header (HTML forms cannot send one, and cross-origin scripts trigger
 * a CORS preflight that only CORS_ORIGINS pass), and a browser-sent Origin must be allowed.
 *
 * This is NOT access control: anything that can reach the API directly can still call it.
 * See docs/DEPLOYMENT.md ("Access control") and docs/FUTURE-LOGIN.md.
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
    if (origin && !this.config.corsOrigins.includes(origin)) {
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
 * Unexpected errors: a log line without personal data, and for the client a plain 500, or a 503
 * that says what to fix when the database is unreachable or not set up (tables missing).
 */
@Catch()
export class QuietErrorsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('Errors');

  override catch(e: unknown, host: ArgumentsHost) {
    if (e instanceof HttpException) return super.catch(e, host);
    // The route pattern, never the URL: a search query can hold a member's name.
    const req = host
      .switchToHttp()
      .getRequest<{ method?: string; route?: { path?: string } }>();
    const problem = databaseProblem(e);
    this.log.error(
      `${req.method} ${req.route?.path ?? '(no route)'} failed: ${problem?.log ?? describeError(e)}`,
    );
    super.catch(
      problem
        ? new HttpException({ statusCode: 503, message: problem.message }, 503)
        : new HttpException({ statusCode: 500, message: 'Internal server error' }, 500),
      host,
    );
  }
}
