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
import { PrismaService } from '../database/prisma.service.js';
import type { AdminRole } from '../generated/prisma/enums.js';

export const ROLES_KEY = 'roles';
export const Roles = (...roles: AdminRole[]) => SetMetadata(ROLES_KEY, roles);
export const OPTIONAL_AUTH_KEY = 'optionalAuth';
export const OptionalAuth = () => SetMetadata(OPTIONAL_AUTH_KEY, true);

export const ACCESS_COOKIE = 'bnb_access';
export const REFRESH_COOKIE = 'bnb_refresh';

export interface AuthenticatedAdmin {
  id: string;
  username: string;
  fullName: string | null;
  email: string | null;
  mobile: string | null;
  role: AdminRole;
  active: boolean;
  lastLoginAt: Date | null;
  sessionId: string;
}

export interface AccessTokenPayload {
  sub: string;
  username: string;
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

    const session = await this.prisma.withRetry(() =>
      this.prisma.adminSession.findUnique({
        where: { id: payload.sid },
        include: { admin: true },
      }),
    );
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      session.adminId !== payload.sub ||
      !session.admin.active
    ) {
      return null;
    }

    return {
      id: session.admin.id,
      username: session.admin.username,
      fullName: session.admin.fullName,
      email: session.admin.email,
      mobile: session.admin.mobile,
      role: session.admin.role,
      active: session.admin.active,
      lastLoginAt: session.admin.lastLoginAt,
      sessionId: session.id,
    };
  }
}
