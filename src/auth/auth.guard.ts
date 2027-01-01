import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { AppConfig } from '../config.js';
import { DB_SCHEMA, PrismaService } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import type { AdminRole } from '../generated/prisma/enums.js';

const ADMIN_SESSIONS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."admin_sessions"`);
const ADMINS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."admins"`);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ROLES_KEY = 'roles';
export const Roles = (...roles: AdminRole[]) => SetMetadata(ROLES_KEY, roles);
export const OPTIONAL_AUTH_KEY = 'optionalAuth';
export const OptionalAuth = () => SetMetadata(OPTIONAL_AUTH_KEY, true);

export const ACCESS_COOKIE = 'bnb_access';
export const REFRESH_COOKIE = 'bnb_refresh';

export interface AuthenticatedAdmin {
  id: string;
  fullName: string | null;
  email: string | null;
  mobile: string | null;
  role: AdminRole;
  active: boolean;
  ptEnabled: boolean;
  lastLoginAt: Date | null;
  sessionId: string;
}

export interface AccessTokenPayload {
  sub: string;
  email: string | null;
  role: AdminRole;
  sid: string;
  typ: 'access';
}

export type AuthenticatedRequest = Request & {
  admin?: AuthenticatedAdmin;
  cookies?: Record<string, string | undefined>;
};

/**
 * Verifies the HttpOnly access cookie and ensures the backing session in PostgreSQL
 * is active and unrevoked. Runs on every request; routes decorated with `@Roles(...)`
 * require a valid authenticated session.
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<AdminRole[]>(
      ROLES_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    const optionalAuth = this.reflector.getAllAndOverride<boolean>(
      OPTIONAL_AUTH_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    // Avoid checking admin_sessions in PostgreSQL on public routes unless required or opted in.
    if (!requiredRoles?.length && !optionalAuth) return true;

    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    const admin = await this.resolveAdmin(req);
    if (admin) req.admin = admin;

    if (!requiredRoles?.length) return true;
    if (!admin) throw new UnauthorizedException('Authentication required');
    if (!requiredRoles.includes(admin.role)) {
      throw new ForbiddenException('Insufficient permissions');
    }
    return true;
  }

  async resolveAdmin(
    req: AuthenticatedRequest,
  ): Promise<AuthenticatedAdmin | null> {
    const token = req.cookies?.[ACCESS_COOKIE];
    if (!token) return null;
    let payload: AccessTokenPayload;
    try {
      const decoded = jwt.verify(token, this.config.jwtAccessSecret, {
        algorithms: ['HS256'],
      });
      if (
        typeof decoded !== 'object' ||
        decoded === null ||
        decoded.typ !== 'access' ||
        typeof decoded.sub !== 'string' ||
        typeof decoded.sid !== 'string'
      ) {
        return null;
      }
      payload = decoded as AccessTokenPayload;
    } catch {
      return null;
    }

    if (!UUID_PATTERN.test(payload.sid) || !UUID_PATTERN.test(payload.sub)) {
      return null;
    }

    // Single SQL JOIN replaces Prisma's two-query relation load on every authenticated request.
    const [session] = await this.prisma.withRetry(() =>
      this.prisma.$queryRaw<
        {
          session_id: string;
          admin_id: string;
          revoked_at: Date | null;
          expires_at: Date;
          full_name: string | null;
          email: string | null;
          mobile: string | null;
          role: AdminRole;
          active: boolean;
          pt_enabled: boolean;
          last_login_at: Date | null;
        }[]
      >`
        SELECT
          s."id" AS "session_id",
          s."admin_id",
          s."revoked_at",
          s."expires_at",
          a."full_name",
          a."email",
          a."mobile",
          a."role",
          a."active",
          a."pt_enabled",
          a."last_login_at"
        FROM ${ADMIN_SESSIONS_TABLE} AS s
        INNER JOIN ${ADMINS_TABLE} AS a ON a."id" = s."admin_id"
        WHERE s."id" = ${payload.sid}::uuid
        LIMIT 1`,
    );
    if (
      !session ||
      session.revoked_at ||
      session.expires_at <= new Date() ||
      session.admin_id !== payload.sub ||
      !session.active
    ) {
      return null;
    }

    return {
      id: session.admin_id,
      fullName: session.full_name,
      email: session.email,
      mobile: session.mobile,
      role: session.role,
      active: session.active,
      ptEnabled: session.pt_enabled,
      lastLoginAt: session.last_login_at,
      sessionId: session.session_id,
    };
  }
}
