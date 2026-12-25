import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import type { AuditService } from '../audit/audit.module.js';
import type { AppConfig } from '../config.js';
import type { PrismaService } from '../database/prisma.service.js';
import { AuthService } from './auth.service.js';

describe('AuthService.onModuleInit bootstrap safety', () => {
  const origEmail = process.env.ADMIN_EMAIL;
  const origPw = process.env.ADMIN_PASSWORD;

  afterEach(() => {
    if (origEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = origEmail;
    if (origPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = origPw;
    vi.restoreAllMocks();
  });

  function makeService(adminUser: {
    count: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  }) {
    return new AuthService(
      { adminUser } as unknown as PrismaService,
      {} as AppConfig,
      { record: vi.fn() } as unknown as AuditService,
    );
  }

  it('skips silently when env vars are unset or an admin already exists', async () => {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    const count = vi.fn().mockResolvedValue(1);
    const create = vi.fn();
    const svc = makeService({ count, create });
    await svc.onModuleInit();
    expect(count).not.toHaveBeenCalled();

    process.env.ADMIN_EMAIL = 'admin@example.com';
    process.env.ADMIN_PASSWORD = 'weak';
    await svc.onModuleInit();
    expect(count).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('warns without leaking email or password when ADMIN_EMAIL or ADMIN_PASSWORD is invalid', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const count = vi.fn().mockResolvedValue(0);
    const create = vi.fn();
    const svc = makeService({ count, create });

    const badEmail = 'not-a-valid-email-secret';
    process.env.ADMIN_EMAIL = badEmail;
    process.env.ADMIN_PASSWORD = 'StrongPassword123!';
    await svc.onModuleInit();
    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(badEmail);

    warn.mockClear();
    const secretEmail = 'owner.bootstrap@example.com';
    const weakPassword = 'weakpasswordonly';
    process.env.ADMIN_EMAIL = secretEmail;
    process.env.ADMIN_PASSWORD = weakPassword;
    await svc.onModuleInit();
    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const pwMsg = String(warn.mock.calls[0][0]);
    expect(pwMsg).not.toContain(secretEmail);
    expect(pwMsg).not.toContain(weakPassword);
  });

  it('creates the first ADMIN securely and never logs email, password, or hash on success or DB error', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const secretEmail = 'First.Admin@Example.com';
    const secretPw = 'StrongBootstrap123!';
    process.env.ADMIN_EMAIL = secretEmail;
    process.env.ADMIN_PASSWORD = secretPw;

    const count = vi.fn().mockResolvedValue(0);
    const create = vi.fn().mockResolvedValue({ id: '1' });
    const svc = makeService({ count, create });

    await svc.onModuleInit();
    expect(create).toHaveBeenCalledTimes(1);
    const createdData = create.mock.calls[0][0].data as {
      email: string;
      role: string;
      passwordHash: string;
    };
    expect(createdData.email).toBe('first.admin@example.com');
    expect(createdData.role).toBe('ADMIN');
    expect(createdData.passwordHash).toMatch(/^\$argon2id\$/);
    const logOutput = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logOutput).not.toContain('first.admin@example.com');
    expect(logOutput).not.toContain(secretPw);
    expect(logOutput).not.toContain(createdData.passwordHash);

    // Database error path logs safely without leaking raw message, email, or password.
    const dbSecret = 'raw db message quoting First.Admin@Example.com and StrongBootstrap123!';
    const failing = makeService({
      count: vi.fn().mockRejectedValue(new Error(dbSecret)),
      create: vi.fn(),
    });
    await expect(failing.onModuleInit()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const warnOutput = String(warn.mock.calls[0][0]);
    expect(warnOutput).toContain('Initial admin bootstrap failed');
    expect(warnOutput).not.toContain(secretPw);
    expect(warnOutput).not.toContain('First.Admin@Example.com');
    expect(warnOutput).not.toContain('raw db message');
  });
});
