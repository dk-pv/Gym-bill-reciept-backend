import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import type { CookieOptions, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.module.js';
import { AppConfig } from '../config.js';
import { PrismaService } from '../database/prisma.service.js';
import type { AdminRole } from '../generated/prisma/enums.js';
import {
  ACCESS_COOKIE,
  type AccessTokenPayload,
  type AuthenticatedAdmin,
  REFRESH_COOKIE,
} from './auth.guard.js';

interface RefreshTokenPayload {
  sub: string;
  sid: string;
  jti: string;
  typ: 'refresh';
}

const ARGON_OPTIONS = {
  algorithm: 2, // Algorithm.Argon2id
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

// Precomputed valid Argon2id hash so unknown-username logins still execute Argon2 verification.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly log = new Logger('Auth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /**
   * Optional controlled bootstrap for initial deployment: creates the first ADMIN account
   * only when ADMIN_USERNAME and ADMIN_PASSWORD are provided and no admins exist yet.
   */
  async onModuleInit() {
    const username = process.env.ADMIN_USERNAME?.trim().toLowerCase();
    const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || null;
    const password = process.env.ADMIN_PASSWORD;
    if (!username || !password) return;
    try {
      const count = await this.prisma.adminUser.count();
      if (count > 0) return;
      const passwordHash = await this.hashPassword(password);
      await this.prisma.adminUser.create({
        data: { username, email, passwordHash, role: 'ADMIN', active: true },
      });
      this.log.log(`Seeded initial admin user "${username}"`);
    } catch {
      // Ignored if database is unreachable or unmigrated at boot; startupCheck reports it.
    }
  }

  hashPassword(password: string): Promise<string> {
    return hash(password, ARGON_OPTIONS);
  }

  verifyPassword(passwordHash: string, password: string): Promise<boolean> {
    return verify(passwordHash, password).catch(() => false);
  }

  async login(identifier: string, password: string, res: Response) {
    const normalized = identifier.trim().toLowerCase();
    const admin = normalized
      ? await this.prisma.withRetry(() =>
          this.prisma.adminUser.findFirst({
            where: {
              OR: [{ username: normalized }, { email: normalized }],
            },
          }),
        )
      : null;

    const ok = await this.verifyPassword(
      admin?.passwordHash ?? DUMMY_PASSWORD_HASH,
      password,
    );
    if (!admin || !ok) {
      throw new UnauthorizedException('Invalid username or password.');
    }
    // Only reveal deactivation after password verification so usernames cannot be enumerated.
    if (!admin.active) {
      throw new ForbiddenException('Your account has been deactivated.');
    }

    const now = new Date();
    const sessionId = randomUUID();
    const { accessToken, refreshToken, expiresAt } = this.issueTokens(
      admin.id,
      admin.username,
      admin.role,
      sessionId,
    );
    await this.prisma.adminSession.create({
      data: {
        id: sessionId,
        adminId: admin.id,
        refreshTokenHash: sha256(refreshToken),
        expiresAt,
        lastUsedAt: now,
      },
    });
    await this.prisma.adminUser.update({
      where: { id: admin.id },
      data: { lastLoginAt: now },
    });
    await this.audit.record({
      actorId: admin.id,
      actorName: admin.fullName?.trim() || admin.username,
      actorRole: admin.role,
      action: 'LOGIN',
      targetType: 'auth',
      targetId: admin.id,
      summary: `${admin.role} "${admin.username}" signed in`,
    });
    this.setSessionCookies(res, accessToken, refreshToken);
    this.log.log(`${admin.role} "${admin.username}" signed in`);
    return {
      id: admin.id,
      username: admin.username,
      fullName: admin.fullName ?? admin.username,
      email: admin.email,
      mobile: admin.mobile,
      role: admin.role,
      active: admin.active,
      lastLoginAt: now,
    };
  }

  async refresh(refreshToken: string | undefined, res: Response) {
    if (!refreshToken) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }
    let payload: RefreshTokenPayload;
    try {
      const decoded = jwt.verify(refreshToken, this.config.jwtRefreshSecret, {
        algorithms: ['HS256'],
      });
      if (
        typeof decoded !== 'object' ||
        decoded === null ||
        decoded.typ !== 'refresh' ||
        typeof decoded.sub !== 'string' ||
        typeof decoded.sid !== 'string'
      ) {
        throw new Error('Invalid refresh token');
      }
      payload = decoded as RefreshTokenPayload;
    } catch {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }

    const session = await this.prisma.withRetry(() =>
      this.prisma.adminSession.findUnique({
        where: { id: payload.sid },
        include: { admin: true },
      }),
    );
    const now = new Date();
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.adminId !== payload.sub ||
      !session.admin.active
    ) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }

    const presentedHash = sha256(refreshToken);
    if (!sameHash(presentedHash, session.refreshTokenHash)) {
      const msSinceLastUse = session.lastUsedAt
        ? now.getTime() - session.lastUsedAt.getTime()
        : Infinity;
      if (msSinceLastUse < 2_000) {
        // Concurrent request racing immediately after an adjacent rotation: reject this caller
        // without revoking the legitimate active session or wiping newly issued cookies.
        throw new UnauthorizedException('Session refresh already in progress');
      }
      // Genuine refresh token replay detected outside any race window: revoke the session.
      await this.prisma.adminSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: now },
      });
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session revoked');
    }

    const rotated = this.issueTokens(
      session.admin.id,
      session.admin.username,
      session.admin.role,
      session.id,
    );
    // Atomic CAS: only rotate if refreshTokenHash still matches and session wasn't concurrently updated/revoked.
    const { count } = await this.prisma.adminSession.updateMany({
      where: {
        id: session.id,
        refreshTokenHash: presentedHash,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        refreshTokenHash: sha256(rotated.refreshToken),
        expiresAt: rotated.expiresAt,
        lastUsedAt: now,
      },
    });
    if (count === 0) {
      const latest = await this.prisma.withRetry(() =>
        this.prisma.adminSession.findUnique({ where: { id: session.id } }),
      );
      if (!latest || latest.revokedAt || latest.expiresAt <= now) {
        this.clearSessionCookies(res);
        throw new UnauthorizedException('Session expired');
      }
      // Concurrent refresh already rotated this session; don't overwrite its new cookie or revoke.
      throw new UnauthorizedException('Session refresh already in progress');
    }
    this.setSessionCookies(res, rotated.accessToken, rotated.refreshToken);
    return {
      id: session.admin.id,
      username: session.admin.username,
      fullName: session.admin.fullName ?? session.admin.username,
      email: session.admin.email,
      mobile: session.admin.mobile,
      role: session.admin.role,
      active: session.admin.active,
      lastLoginAt: session.admin.lastLoginAt,
    };
  }

  async logout(
    admin: AuthenticatedAdmin | undefined,
    refreshToken: string | undefined,
    res: Response,
  ) {
    let sessionId = admin?.sessionId;
    if (!sessionId && refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, this.config.jwtRefreshSecret, {
          algorithms: ['HS256'],
        }) as Partial<RefreshTokenPayload>;
        if (typeof decoded.sid === 'string') sessionId = decoded.sid;
      } catch {
        // Invalid/expired cookie: still clear cookies below.
      }
    }
    if (sessionId) {
      await this.prisma.adminSession.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    if (admin) {
      await this.audit.record({
        actor: admin,
        action: 'LOGOUT',
        targetType: 'auth',
        targetId: admin.id,
        summary: `${admin.role} "${admin.username}" signed out`,
      });
    }
    this.clearSessionCookies(res);
    return { ok: true };
  }

  private issueTokens(
    adminId: string,
    username: string,
    role: AdminRole,
    sessionId: string,
  ) {
    const accessPayload: AccessTokenPayload = {
      sub: adminId,
      username,
      role,
      sid: sessionId,
      typ: 'access',
    };
    const refreshPayload: RefreshTokenPayload = {
      sub: adminId,
      sid: sessionId,
      jti: randomUUID(),
      typ: 'refresh',
    };
    const accessToken = jwt.sign(accessPayload, this.config.jwtAccessSecret, {
      algorithm: 'HS256',
      expiresIn: this.config.accessTtlSeconds,
    });
    const refreshToken = jwt.sign(refreshPayload, this.config.jwtRefreshSecret, {
      algorithm: 'HS256',
      expiresIn: this.config.refreshTtlSeconds,
    });
    const expiresAt = new Date(
      Date.now() + this.config.refreshTtlSeconds * 1000,
    );
    return { accessToken, refreshToken, expiresAt };
  }

  private cookieBase(path: string): CookieOptions {
    const opts: CookieOptions = {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: this.config.cookieSameSite,
      path,
    };
    if (this.config.cookiePartitioned) {
      opts.partitioned = true;
    }
    return opts;
  }

  private setSessionCookies(
    res: Response,
    accessToken: string,
    refreshToken: string,
  ) {
    res.cookie(ACCESS_COOKIE, accessToken, {
      ...this.cookieBase('/api/v1'),
      maxAge: this.config.accessTtlSeconds * 1000,
    });
    res.cookie(REFRESH_COOKIE, refreshToken, {
      ...this.cookieBase('/api/v1/auth'),
      maxAge: this.config.refreshTtlSeconds * 1000,
    });
  }

  private clearSessionCookies(res: Response) {
    res.clearCookie(ACCESS_COOKIE, this.cookieBase('/api/v1'));
    res.clearCookie(REFRESH_COOKIE, this.cookieBase('/api/v1/auth'));
  }
}
