import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { AppConfig } from '../config.js';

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
