import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import { AuditService } from '../audit/audit.module.js';
import { type AuthenticatedRequest, Roles } from '../auth/auth.guard.js';
import { AuthService } from '../auth/auth.service.js';
import {
  IsInternationalPhone,
  normalizeInternationalPhone,
} from '../common/phone.js';
import {
  DB_SCHEMA,
  isPrismaError,
  PrismaService,
} from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';

const ADMINS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."admins"`);
const STRONG_PASSWORD_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,200}$/;
const STRONG_PASSWORD_MESSAGE =
  'Password must be at least 8 characters and include uppercase, lowercase, and a number.';

const trimLower = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  );

const trimString = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );

class ListAdminsQuery {
  @IsOptional() @IsString() @MaxLength(80) q?: string;
}

/** No role field allowed — always creates role = ADMIN with active = true. */
class CreateAdminDto {
  @trimString()
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Full name is required.' })
  fullName: string;

  @trimLower()
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email: string;

  @trimString()
  @IsString()
  @Matches(/\S/, { message: 'Phone number is required.' })
  @IsInternationalPhone('Please enter a valid phone number.')
  mobile: string;

  @IsString()
  @Matches(STRONG_PASSWORD_PATTERN, { message: STRONG_PASSWORD_MESSAGE })
  password: string;

  @IsString()
  @Length(1, 200, { message: 'Confirm password is required.' })
  confirmPassword: string;
}

/** Password changes must use the separate reset-password endpoint; role cannot be changed. */
class UpdateAdminDto {
  @IsOptional()
  @trimString()
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Full name is required.' })
  fullName?: string;

  @IsOptional()
  @trimLower()
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email?: string;

  @IsOptional()
  @trimString()
  @IsString()
  @Matches(/\S/, { message: 'Phone number is required.' })
  @IsInternationalPhone('Please enter a valid phone number.')
  mobile?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

class ResetAdminPasswordDto {
  @IsString()
  @Matches(STRONG_PASSWORD_PATTERN, { message: STRONG_PASSWORD_MESSAGE })
  password: string;

  @IsString()
  @Length(1, 200, { message: 'Confirm password is required.' })
  confirmPassword: string;
}

const ADMIN_SELECT = {
  id: true,
  username: true,
  fullName: true,
  email: true,
  mobile: true,
  role: true,
  active: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function sanitizeUsernameBase(email: string): string {
  const local = email.split('@')[0] ?? 'admin';
  const cleaned = local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 42);
  return cleaned.length >= 3 ? cleaned : `admin-${cleaned || 'user'}`;
}

@Injectable()
export class AdminsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListAdminsQuery) {
    const q = query.q?.trim();
    const where: Prisma.AdminUserWhereInput = {
      role: 'ADMIN',
      ...(q
        ? {
            OR: [
              { fullName: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { username: { contains: q, mode: 'insensitive' } },
              { mobile: { contains: q } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.withRetry(() =>
      this.prisma.adminUser.findMany({
        where,
        orderBy: [{ active: 'desc' }, { createdAt: 'asc' }],
        select: ADMIN_SELECT,
      }),
    );
    const activeCount = await this.prisma.withRetry(() =>
      this.prisma.adminUser.count({ where: { role: 'ADMIN', active: true } }),
    );
    return {
      data: rows.map((u) => ({ ...u, fullName: u.fullName ?? u.username })),
      total: rows.length,
      activeCount,
    };
  }

  private async pickUniqueUsername(
    tx: Prisma.TransactionClient,
    email: string,
  ): Promise<string> {
    const base = sanitizeUsernameBase(email);
    for (let i = 0; i < 100; i++) {
      const candidate = i === 0 ? base : `${base}-${i + 1}`.slice(0, 80);
      const exists = await tx.adminUser.findUnique({
        where: { username: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`.slice(0, 80);
  }

  async create(
    dto: CreateAdminDto,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match.');
    }
    const email = dto.email.trim().toLowerCase();
    const fullName = dto.fullName.trim();
    const mobile = normalizeInternationalPhone(dto.mobile);
    const passwordHash = await this.auth.hashPassword(dto.password);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const duplicateEmail = await tx.adminUser.findFirst({
          where: { email: { equals: email, mode: 'insensitive' } },
          select: { id: true },
        });
        if (duplicateEmail) {
          throw new ConflictException(
            'An account with this email address already exists.',
          );
        }
        const username = await this.pickUniqueUsername(tx, email);
        const created = await tx.adminUser.create({
          data: {
            username,
            fullName,
            email,
            mobile,
            passwordHash,
            role: 'ADMIN',
            active: true,
          },
          select: ADMIN_SELECT,
        });
        await this.audit.record(
          {
            actor,
            action: 'ADMIN_CREATED',
            targetType: 'admin',
            targetId: created.id,
            summary: `Created admin account "${created.email ?? created.username}" (${fullName})`,
          },
          tx,
        );
        return { ...created, fullName: created.fullName ?? created.username };
      });
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException(
          'An account with this email address already exists.',
        );
      }
      throw e;
    }
  }

  async update(
    id: string,
    dto: UpdateAdminDto,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.adminUser.findFirst({
          where: { id, role: 'ADMIN' },
          select: {
            id: true,
            username: true,
            fullName: true,
            email: true,
            mobile: true,
            active: true,
          },
        });
        if (!existing) throw new NotFoundException('Admin account not found');

        const nextEmail =
          dto.email !== undefined ? dto.email.trim().toLowerCase() : undefined;
        if (nextEmail !== undefined) {
          const duplicate = await tx.adminUser.findFirst({
            where: {
              id: { not: id },
              email: { equals: nextEmail, mode: 'insensitive' },
            },
            select: { id: true },
          });
          if (duplicate) {
            throw new ConflictException(
              'An account with this email address already exists.',
            );
          }
        }

        const statusChanging =
          dto.active !== undefined && dto.active !== existing.active;
        if (statusChanging && dto.active === false) {
          await this.assertCanDeactivate(tx, id, actor.id);
        }

        const nextFullName =
          dto.fullName !== undefined ? dto.fullName.trim() : undefined;
        const nextMobile =
          dto.mobile !== undefined
            ? normalizeInternationalPhone(dto.mobile)
            : undefined;
        const profileChanged =
          (nextFullName !== undefined && nextFullName !== existing.fullName) ||
          (nextEmail !== undefined && nextEmail !== existing.email) ||
          (nextMobile !== undefined && nextMobile !== existing.mobile);

        const updated = await tx.adminUser.update({
          where: { id },
          data: {
            ...(nextFullName !== undefined ? { fullName: nextFullName } : {}),
            ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            ...(nextMobile !== undefined ? { mobile: nextMobile } : {}),
            ...(dto.active !== undefined ? { active: dto.active } : {}),
          },
          select: ADMIN_SELECT,
        });

        if (statusChanging && dto.active === false) {
          await tx.adminSession.updateMany({
            where: { adminId: id, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }

        const label = updated.email ?? updated.username;
        if (profileChanged) {
          await this.audit.record(
            {
              actor,
              action: 'ADMIN_UPDATED',
              targetType: 'admin',
              targetId: id,
              summary: `Updated admin account "${label}"`,
            },
            tx,
          );
        }
        if (statusChanging) {
          await this.audit.record(
            {
              actor,
              action: dto.active ? 'ADMIN_ACTIVATED' : 'ADMIN_DEACTIVATED',
              targetType: 'admin',
              targetId: id,
              summary: dto.active
                ? `Activated admin account "${label}"`
                : `Deactivated admin account "${label}" and revoked active sessions`,
            },
            tx,
          );
        }

        return { ...updated, fullName: updated.fullName ?? updated.username };
      });
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException(
          'An account with this email address already exists.',
        );
      }
      throw e;
    }
  }

  async setActive(
    id: string,
    active: boolean,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    return this.update(id, { active }, actor);
  }

  async resetPassword(
    id: string,
    dto: ResetAdminPasswordDto,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match.');
    }
    const existing = await this.prisma.adminUser.findFirst({
      where: { id, role: 'ADMIN' },
      select: { id: true, username: true, email: true },
    });
    if (!existing) throw new NotFoundException('Admin account not found');
    const passwordHash = await this.auth.hashPassword(dto.password);

    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id },
        data: { passwordHash },
      });
      await tx.adminSession.updateMany({
        where: { adminId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.record(
        {
          actor,
          action: 'ADMIN_PASSWORD_RESET',
          targetType: 'admin',
          targetId: id,
          summary: `Reset password for admin account "${existing.email ?? existing.username}" and revoked active sessions`,
        },
        tx,
      );
    });
    return { ok: true };
  }

  /** Serializes active-admin deactivation checks with row locks to prevent losing the last admin. */
  private async assertCanDeactivate(
    tx: Prisma.TransactionClient,
    targetId: string,
    actorId: string,
  ) {
    if (targetId === actorId) {
      throw new BadRequestException(
        'You cannot deactivate your own admin account.',
      );
    }
    const activeAdmins = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id"
      FROM ${ADMINS_TABLE}
      WHERE "role" = 'ADMIN' AND "active" = true
      FOR UPDATE`;
    if (activeAdmins.length <= 1) {
      throw new ConflictException(
        'Cannot deactivate the last active admin account.',
      );
    }
  }
}

@ApiTags('admins')
@Controller('admin/admins')
@Roles('ADMIN')
export class AdminsController {
  constructor(private readonly admins: AdminsService) {}

  @Get()
  list(@Query() query: ListAdminsQuery) {
    return this.admins.list(query);
  }

  @Post()
  create(@Body() dto: CreateAdminDto, @Req() req: AuthenticatedRequest) {
    return this.admins.create(dto, req.admin!);
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAdminDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.admins.update(id, dto, req.admin!);
  }

  @Post(':id/activate')
  @HttpCode(200)
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.admins.setActive(id, true, req.admin!);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.admins.setActive(id, false, req.admin!);
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResetAdminPasswordDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.admins.resetPassword(id, dto, req.admin!);
  }
}
