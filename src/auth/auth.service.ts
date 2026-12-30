import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import type { CookieOptions, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.module.js';
import { describeError } from '../common/http.js';
import { STRONG_PASSWORD_PATTERN } from '../common/password.js';
import { AppConfig } from '../config.js';
import {
  databaseProblem,
  DB_SCHEMA,
  PrismaService,
} from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import type { AdminRole } from '../generated/prisma/enums.js';

const ADMIN_SESSIONS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."admin_sessions"`);
const ADMINS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."admins"`);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import {
  ACCESS_COOKIE,
  type AccessTokenPayload,
  type AuthenticatedAdmin,
  REFRESH_COOKIE,
} from './auth.guard.js';
import { LoginBackoffTracker } from './login-backoff.js';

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

// Precomputed valid Argon2id hash so unknown-email logins still execute Argon2 verification.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const SESSION_RETENTION_MS = 30 * 24 * 60 * 60_000;
const SESSION_PRUNE_INTERVAL_MS = 60 * 60_000;
const DEV_PERF_LOGS = process.env.NODE_ENV !== 'production';

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Auth');
  private readonly loginBackoff = new LoginBackoffTracker();
  private lastSessionPruneAt = 0;
  private activePrune: Promise<number> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.activePrune) {
      await this.activePrune.catch(() => 0);
    }
  }

  resetLoginBackoff(): void {
    this.loginBackoff.clear();
  }

  /** Deletes sessions expired or revoked more than 30 days ago; preserves active and recent sessions. */
  async pruneExpiredSessions(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - SESSION_RETENTION_MS);
    const { count } = await this.prisma.adminSession.deleteMany({
      where: {
        OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }],
      },
    });
    return count;
  }

  private maybePruneExpiredSessions(now: Date): void {
    const nowMs = now.getTime();
    if (
      this.prisma.isShuttingDown ||
      this.activePrune ||
      nowMs - this.lastSessionPruneAt < SESSION_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    this.lastSessionPruneAt = nowMs;
    const task = this.pruneExpiredSessions(now)
      .then((count) => {
        if (count > 0) this.log.log(`Pruned ${count} expired/revoked session(s)`);
        return count;
      })
      .catch((e: unknown) => {
        const problem = databaseProblem(e);
        this.log.warn(
          `Failed to prune expired/revoked sessions: ${problem?.log ?? describeError(e)}`,
        );
        return 0;
      })
      .finally(() => {
        if (this.activePrune === task) this.activePrune = null;
      });
    this.activePrune = task;
  }

  /**
   * Optional controlled bootstrap for initial deployment: creates the first ADMIN account
   * only when ADMIN_EMAIL and ADMIN_PASSWORD are provided and no admins exist yet.
   * Never logs passwords, hashes, or raw email addresses.
   */
  async onModuleInit() {
    const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD;
    if (!email || !password) return;
    try {
      const count = await this.prisma.adminUser.count();
      if (count > 0) return;
      if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        this.log.warn(
          'Initial admin bootstrap skipped: ADMIN_EMAIL is not a valid email address',
        );
        return;
      }
      if (!STRONG_PASSWORD_PATTERN.test(password)) {
        this.log.warn(
          'Initial admin bootstrap skipped: ADMIN_PASSWORD does not meet password requirements (8+ chars, uppercase, lowercase, and a number)',
        );
        return;
      }
      const passwordHash = await this.hashPassword(password);
      await this.prisma.adminUser.create({
        data: {
          fullName: 'Admin',
          email,
          passwordHash,
          role: 'ADMIN',
          active: true,
        },
      });
      this.log.log('Initial admin bootstrap created the first ADMIN account');
    } catch (e) {
      const problem = databaseProblem(e);
      this.log.warn(
        `Initial admin bootstrap failed: ${problem?.log ?? describeError(e)}`,
      );
    }
  }

  hashPassword(password: string): Promise<string> {
    return hash(password, ARGON_OPTIONS);
  }

  verifyPassword(passwordHash: string, password: string): Promise<boolean> {
    return verify(passwordHash, password).catch(() => false);
  }

  async login(rawEmail: string, password: string, res: Response) {
    const email = rawEmail.trim().toLowerCase();
    const backoff = this.loginBackoff.check(email);
    if (backoff.blocked) {
      res.setHeader('Retry-After', String(backoff.retryAfterSeconds));
      throw new HttpException(
        'Too many failed sign-in attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Exact lowercase lookup hits the unique B-tree index; fall back to case-insensitive for legacy rows.
    const admin = email
      ? await this.prisma.withRetry(async () => {
          const exact = await this.prisma.adminUser.findUnique({
            where: { email },
          });
          if (exact) return exact;
          return this.prisma.adminUser.findFirst({
            where: {
              email: { equals: email, mode: 'insensitive' },
            },
          });
        })
      : null;

    const ok = await this.verifyPassword(
      admin?.passwordHash ?? DUMMY_PASSWORD_HASH,
      password,
    );
    if (!admin || !ok) {
      const failure = this.loginBackoff.recordFailure(email);
      if (failure.newlyLockedOut) {
        await this.audit.record({
          actorId: null,
          actorName: null,
          actorRole: null,
          action: 'LOGIN_LOCKED_OUT',
          targetType: 'auth',
          targetId: admin?.id,
          summary: admin
            ? `Temporary login cooldown applied for ${admin.role} account`
            : 'Temporary login cooldown applied after repeated failed attempts',
          metadata: {
            cooldownSeconds: failure.retryAfterSeconds,
            accountKnown: Boolean(admin),
          },
        });
        res.setHeader('Retry-After', String(failure.retryAfterSeconds));
        throw new HttpException(
          'Too many failed sign-in attempts. Please try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Invalid email or password.');
    }
    this.loginBackoff.reset(email);
    // Only reveal deactivation after password verification so emails cannot be enumerated.
    if (!admin.active) {
      throw new ForbiddenException('Your account has been deactivated.');
    }

    const now = new Date();
    const sessionId = randomUUID();
    const { accessToken, refreshToken, expiresAt } = this.issueTokens(
      admin.id,
      admin.email,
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
    const label = admin.email ?? admin.id;
    // Sequential on one warm socket avoids opening a second concurrent Neon TLS connection on cold login.
    await this.prisma.adminUser.update({
      where: { id: admin.id },
      data: { lastLoginAt: now },
    });
    await this.audit.record({
      actorId: admin.id,
      actorName: admin.fullName?.trim() || admin.email || null,
      actorRole: admin.role,
      action: 'LOGIN',
      targetType: 'auth',
      targetId: admin.id,
      summary: `${admin.role} "${label}" signed in`,
    });
    this.maybePruneExpiredSessions(now);
    this.setSessionCookies(res, accessToken, refreshToken);
    // Log only role and UUID — never email addresses or credentials.
    this.log.log(`${admin.role} signed in (id=${admin.id})`);
    return {
      id: admin.id,
      fullName: admin.fullName ?? admin.email ?? 'User',
      email: admin.email,
      mobile: admin.mobile,
      role: admin.role,
      active: admin.active,
      lastLoginAt: now,
    };
  }

  async refresh(
    refreshToken: string | undefined,
    res: Response,
    requestId?: string,
  ) {
    const totalStart = performance.now();
    if (!refreshToken) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }
    const verifyStart = performance.now();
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
    const verifyMs = performance.now() - verifyStart;

    if (!UUID_PATTERN.test(payload.sid) || !UUID_PATTERN.test(payload.sub)) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }

    const poolBefore = DEV_PERF_LOGS ? this.prisma.poolStats() : undefined;
    const lookupStart = performance.now();
    const [session] = await this.prisma.withRetry(() =>
      this.prisma.$queryRaw<
        {
          id: string;
          admin_id: string;
          refresh_token_hash: string;
          revoked_at: Date | null;
          expires_at: Date;
          last_used_at: Date | null;
          full_name: string | null;
          email: string | null;
          mobile: string | null;
          role: AdminRole;
          active: boolean;
          last_login_at: Date | null;
        }[]
      >`
        SELECT
          s."id",
          s."admin_id",
          s."refresh_token_hash",
          s."revoked_at",
          s."expires_at",
          s."last_used_at",
          a."full_name",
          a."email",
          a."mobile",
          a."role",
          a."active",
          a."last_login_at"
        FROM ${ADMIN_SESSIONS_TABLE} AS s
        INNER JOIN ${ADMINS_TABLE} AS a ON a."id" = s."admin_id"
        WHERE s."id" = ${payload.sid}::uuid
        LIMIT 1`,
    );
    const lookupMs = performance.now() - lookupStart;
    const now = new Date();
    if (
      !session ||
      session.revoked_at ||
      session.expires_at <= now ||
      session.admin_id !== payload.sub ||
      !session.active
    ) {
      this.clearSessionCookies(res);
      throw new UnauthorizedException('Session expired');
    }

    const presentedHash = sha256(refreshToken);
    if (!sameHash(presentedHash, session.refresh_token_hash)) {
      const msSinceLastUse = session.last_used_at
        ? now.getTime() - session.last_used_at.getTime()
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
      session.admin_id,
      session.email,
      session.role,
      session.id,
    );
    const rotateStart = performance.now();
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
    if (DEV_PERF_LOGS) {
      const rotateMs = performance.now() - rotateStart;
      const totalMs = performance.now() - totalStart;
      if (totalMs >= 250) {
        const pool = this.prisma.poolStats();
        const reqPrefix = requestId ? `[${requestId}] ` : '';
        const beforeTag = poolBefore
          ? ` poolBefore=${poolBefore.totalCount}/${poolBefore.idleCount}/${poolBefore.waitingCount}`
          : '';
        this.log.debug(
          `${reqPrefix}POST /auth/refresh verify=${verifyMs.toFixed(1)}ms lookup=${lookupMs.toFixed(1)}ms rotate=${rotateMs.toFixed(1)}ms total=${totalMs.toFixed(1)}ms${beforeTag} pool=${pool.totalCount}/${pool.idleCount}/${pool.waitingCount}`,
        );
      }
    }
    return {
      id: session.admin_id,
      fullName: session.full_name ?? session.email ?? 'User',
      email: session.email,
      mobile: session.mobile,
      role: session.role,
      active: session.active,
      lastLoginAt: session.last_login_at,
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
    // Sequential on one warm socket avoids opening a second concurrent Neon TLS connection on logout.
    if (sessionId) {
      await this.prisma.adminSession.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    if (admin) {
      const label = admin.email ?? admin.fullName ?? admin.id;
      await this.audit.record({
        actor: admin,
        action: 'LOGOUT',
        targetType: 'auth',
        targetId: admin.id,
        summary: `${admin.role} "${label}" signed out`,
      });
    }
    this.clearSessionCookies(res);
    return { ok: true };
  }

  private issueTokens(
    adminId: string,
    email: string | null,
    role: AdminRole,
    sessionId: string,
  ) {
    const accessPayload: AccessTokenPayload = {
      sub: adminId,
      email,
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
