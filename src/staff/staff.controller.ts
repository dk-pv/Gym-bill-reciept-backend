import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AuditService } from '../audit/audit.module.js';
import {
  type AuthenticatedAdmin,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { AuthService } from '../auth/auth.service.js';
import { Decimal, MONEY_PATTERN } from '../common/money.js';
import {
  STRONG_PASSWORD_MESSAGE,
  STRONG_PASSWORD_PATTERN,
} from '../common/password.js';
import {
  IsInternationalPhone,
  normalizeInternationalPhone,
} from '../common/phone.js';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { receiptTextProblem } from '../receipts/receipt-fonts.js';
import { AdminsController, AdminsService } from './admins.controller.js';

const trimLower = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  );

const emptyToNull = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || null : value,
  );

class ListStaffQuery {
  @IsOptional() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
}

/** No role or username field allowed — staff creation always produces role = STAFF with unique email. */
class CreateStaffDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Name is required.' })
  fullName: string;

  @trimLower()
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email: string;

  @IsOptional()
  @emptyToNull()
  @IsInternationalPhone('Please enter a valid mobile number.')
  mobile?: string | null;

  @IsString()
  @Matches(STRONG_PASSWORD_PATTERN, { message: STRONG_PASSWORD_MESSAGE })
  password: string;

  @IsString()
  @Length(1, 200, { message: 'Confirm password is required.' })
  confirmPassword: string;

  @IsOptional() @IsBoolean() active?: boolean;

  @IsOptional() @IsBoolean() ptEnabled?: boolean;

  @IsOptional()
  @Matches(MONEY_PATTERN, {
    message: 'ptRatePerSession must be an amount like "500" or "500.00"',
  })
  ptRatePerSession?: string;
}

/** No role, username, or password field allowed here — prevents privilege escalation. */
class UpdateStaffDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Name is required.' })
  fullName?: string;

  @IsOptional()
  @trimLower()
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(160)
  email?: string;

  @IsOptional()
  @emptyToNull()
  @IsInternationalPhone('Please enter a valid mobile number.')
  mobile?: string | null;

  @IsOptional() @IsBoolean() ptEnabled?: boolean;

  @IsOptional()
  @Matches(MONEY_PATTERN, {
    message: 'ptRatePerSession must be an amount like "500" or "500.00"',
  })
  ptRatePerSession?: string;
}

class ResetStaffPasswordDto {
  @IsString()
  @Matches(STRONG_PASSWORD_PATTERN, { message: STRONG_PASSWORD_MESSAGE })
  password: string;

  @IsString()
  @Length(1, 200, { message: 'Confirm password is required.' })
  confirmPassword: string;
}

const STAFF_SELECT = {
  id: true,
  fullName: true,
  email: true,
  mobile: true,
  role: true,
  active: true,
  ptEnabled: true,
  ptRatePerSession: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { createdReceipts: true } },
} as const;

function validateStaffPtSettings(
  dto: { ptEnabled?: boolean | null; ptRatePerSession?: string | null },
  fullName: string,
  existing?: { ptEnabled: boolean; ptRatePerSession: Decimal },
) {
  if (dto.ptEnabled === null) {
    throw new BadRequestException('ptEnabled cannot be null.');
  }
  if (dto.ptRatePerSession === null) {
    throw new BadRequestException('ptRatePerSession cannot be null.');
  }
  const nextPtEnabled = dto.ptEnabled ?? existing?.ptEnabled ?? false;
  const nextPtRate =
    dto.ptRatePerSession !== undefined
      ? dto.ptRatePerSession
      : (existing?.ptRatePerSession.toString() ?? '0');
  if (
    dto.ptRatePerSession !== undefined &&
    Number(dto.ptRatePerSession) <= 0
  ) {
    throw new BadRequestException(
      'PT rate per session must be greater than 0.',
    );
  }
  if (nextPtEnabled && Number(nextPtRate) <= 0) {
    throw new BadRequestException(
      'Enter a PT rate per session before enabling Personal Training.',
    );
  }
  if (nextPtEnabled) {
    const problem = receiptTextProblem(fullName);
    if (problem) {
      throw new BadRequestException(
        `Staff name ${problem} (required when enabled for Personal Training).`,
      );
    }
  }
  return { nextPtEnabled, nextPtRate };
}

@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListStaffQuery) {
    const q = query.q?.trim();
    const where = {
      role: 'STAFF' as const,
      ...(q
        ? {
            OR: [
              { fullName: { contains: q, mode: 'insensitive' as const } },
              { email: { contains: q, mode: 'insensitive' as const } },
              { mobile: { contains: q } },
            ],
          }
        : {}),
    };
    const skip = (query.page - 1) * query.pageSize;
    const { total, rows } = await this.prisma.withRetry(async () => {
      const total = await this.prisma.adminUser.count({ where });
      const rows =
        skip >= total
          ? []
          : await this.prisma.adminUser.findMany({
              where,
              orderBy: [{ createdAt: 'desc' }, { email: 'asc' }],
              skip,
              take: query.pageSize,
              select: STAFF_SELECT,
            });
      return { total, rows };
    });
    return {
      data: rows.map(({ _count, ...u }) => ({
        ...u,
        fullName: u.fullName ?? u.email ?? 'Staff',
        receiptCount: _count.createdReceipts,
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  async get(id: string) {
    const staff = await this.prisma.withRetry(() =>
      this.prisma.adminUser.findFirst({
        where: { id, role: 'STAFF' },
        select: STAFF_SELECT,
      }),
    );
    if (!staff) throw new NotFoundException('Staff account not found');

    const receipts = await this.prisma.withRetry(() =>
      this.prisma.receipt.findMany({
        where: { createdByAdminId: id },
        orderBy: { issuedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          receiptNumber: true,
          status: true,
          issuedAt: true,
          memberName: true,
          memberCode: true,
          memberPhone: true,
          membershipType: true,
          total: true,
          paymentMethod: true,
          createdByAdminId: true,
          createdByUsername: true,
          createdByName: true,
          createdByRole: true,
        },
      }),
    );

    const activity = await this.prisma.withRetry(() =>
      this.prisma.auditLog.findMany({
        where: {
          OR: [{ actorId: id }, { targetType: 'staff', targetId: id }],
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    );

    const { _count, ...rest } = staff;
    return {
      ...rest,
      fullName: rest.fullName ?? rest.email ?? 'Staff',
      receiptCount: _count.createdReceipts,
      receipts,
      activity,
    };
  }

  async listPtEnabledForBilling(
    actor?: Pick<AuthenticatedAdmin, 'id' | 'role' | 'ptEnabled'>,
  ) {
    // PT-enabled STAFF accounts may only see their own PT profile; ADMIN and normal STAFF see all eligible PT staff.
    const scopeToSelf = actor?.role === 'STAFF' && actor.ptEnabled;
    const rows = await this.prisma.withRetry(() =>
      this.prisma.adminUser.findMany({
        where: {
          ...(scopeToSelf ? { id: actor.id } : {}),
          role: 'STAFF',
          active: true,
          ptEnabled: true,
          ptRatePerSession: { gt: 0 },
        },
        orderBy: [{ fullName: 'asc' }, { email: 'asc' }],
        select: {
          id: true,
          fullName: true,
          ptRatePerSession: true,
        },
      }),
    );
    return rows.map((u) => ({
      id: u.id,
      fullName: u.fullName?.trim() || 'PT Staff',
      ptRatePerSession: u.ptRatePerSession,
    }));
  }

  async create(dto: CreateStaffDto, actor: NonNullable<AuthenticatedRequest['admin']>) {
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match.');
    }
    const email = dto.email.trim().toLowerCase();
    const fullName = dto.fullName.trim();
    const mobile = dto.mobile ? normalizeInternationalPhone(dto.mobile) : null;
    const { nextPtEnabled, nextPtRate } = validateStaffPtSettings(dto, fullName);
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
        const created = await tx.adminUser.create({
          data: {
            fullName,
            email,
            mobile,
            passwordHash,
            role: 'STAFF',
            active: dto.active ?? true,
            ptEnabled: nextPtEnabled,
            ptRatePerSession: nextPtRate,
          },
          select: STAFF_SELECT,
        });
        await this.audit.record(
          {
            actor,
            action: 'STAFF_CREATED',
            targetType: 'staff',
            targetId: created.id,
            summary: `Created staff account "${created.email ?? fullName}" (${fullName})`,
            metadata: {
              ptEnabled: created.ptEnabled,
              ...(created.ptEnabled
                ? { ptRatePerSession: created.ptRatePerSession.toString() }
                : {}),
            },
          },
          tx,
        );
        const { _count, ...rest } = created;
        return {
          ...rest,
          fullName: rest.fullName ?? rest.email ?? 'Staff',
          receiptCount: _count.createdReceipts,
        };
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
    dto: UpdateStaffDto,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.adminUser.findFirst({
          where: { id, role: 'STAFF' },
        });
        if (!existing) throw new NotFoundException('Staff account not found');

        const nextFullName =
          dto.fullName !== undefined
            ? dto.fullName.trim()
            : (existing.fullName ?? '').trim();
        const { nextPtEnabled, nextPtRate } = validateStaffPtSettings(
          dto,
          nextFullName,
          {
            ptEnabled: existing.ptEnabled,
            ptRatePerSession: existing.ptRatePerSession,
          },
        );
        const nextEmail =
          dto.email !== undefined ? dto.email.trim().toLowerCase() : undefined;
        if (nextEmail !== undefined) {
          const duplicateEmail = await tx.adminUser.findFirst({
            where: {
              id: { not: id },
              email: { equals: nextEmail, mode: 'insensitive' },
            },
            select: { id: true },
          });
          if (duplicateEmail) {
            throw new ConflictException(
              'An account with this email address already exists.',
            );
          }
        }
        const nextMobile =
          dto.mobile !== undefined
            ? dto.mobile
              ? normalizeInternationalPhone(dto.mobile)
              : null
            : undefined;
        const profileChanged =
          (dto.fullName !== undefined && nextFullName !== existing.fullName) ||
          (nextEmail !== undefined && nextEmail !== existing.email) ||
          (nextMobile !== undefined && nextMobile !== existing.mobile);
        const ptChanged =
          nextPtEnabled !== existing.ptEnabled ||
          new Decimal(nextPtRate).comparedTo(existing.ptRatePerSession) !== 0;

        const updated = await tx.adminUser.update({
          where: { id },
          data: {
            ...(dto.fullName !== undefined ? { fullName: nextFullName } : {}),
            ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            ...(nextMobile !== undefined ? { mobile: nextMobile } : {}),
            ...(dto.ptEnabled !== undefined ? { ptEnabled: nextPtEnabled } : {}),
            ...(dto.ptRatePerSession !== undefined
              ? { ptRatePerSession: nextPtRate }
              : {}),
          },
          select: STAFF_SELECT,
        });
        const label = updated.email ?? updated.fullName ?? updated.id;
        if (profileChanged || !ptChanged) {
          await this.audit.record(
            {
              actor,
              action: 'STAFF_UPDATED',
              targetType: 'staff',
              targetId: updated.id,
              summary: `Updated staff account "${label}"`,
            },
            tx,
          );
        }
        if (ptChanged) {
          const prevRate = existing.ptRatePerSession.toString();
          const newRate = updated.ptRatePerSession.toString();
          const summary = !updated.ptEnabled
            ? `Disabled PT for staff "${label}"`
            : !existing.ptEnabled
              ? `Enabled PT for staff "${label}" (₹${newRate}/session)`
              : `Updated PT rate for staff "${label}" (₹${prevRate} → ₹${newRate}/session)`;
          await this.audit.record(
            {
              actor,
              action: 'STAFF_PT_UPDATED',
              targetType: 'staff',
              targetId: updated.id,
              summary,
              metadata: {
                previousPtEnabled: existing.ptEnabled,
                ptEnabled: updated.ptEnabled,
                previousPtRatePerSession: prevRate,
                ptRatePerSession: newRate,
              },
            },
            tx,
          );
        }
        const { _count, ...rest } = updated;
        return {
          ...rest,
          fullName: rest.fullName ?? rest.email ?? 'Staff',
          receiptCount: _count.createdReceipts,
        };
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
    const existing = await this.prisma.adminUser.findFirst({
      where: { id, role: 'STAFF' },
    });
    if (!existing) throw new NotFoundException('Staff account not found');

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.adminUser.update({
        where: { id },
        data: { active },
        select: STAFF_SELECT,
      });
      if (!active) {
        // Immediately revoke all active sessions on deactivation.
        await tx.adminSession.updateMany({
          where: { adminId: id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      const label = updated.email ?? updated.fullName ?? updated.id;
      await this.audit.record(
        {
          actor,
          action: active ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED',
          targetType: 'staff',
          targetId: id,
          summary: active
            ? `Activated staff account "${label}"`
            : `Deactivated staff account "${label}" and revoked active sessions`,
        },
        tx,
      );
      const { _count, ...rest } = updated;
      return {
        ...rest,
        fullName: rest.fullName ?? rest.email ?? 'Staff',
        receiptCount: _count.createdReceipts,
      };
    });
  }

  async resetPassword(
    id: string,
    dto: ResetStaffPasswordDto,
    actor: NonNullable<AuthenticatedRequest['admin']>,
  ) {
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match.');
    }
    const existing = await this.prisma.adminUser.findFirst({
      where: { id, role: 'STAFF' },
    });
    if (!existing) throw new NotFoundException('Staff account not found');
    const passwordHash = await this.auth.hashPassword(dto.password);

    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id },
        data: { passwordHash },
      });
      // Immediately revoke all existing sessions when password is reset.
      await tx.adminSession.updateMany({
        where: { adminId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.record(
        {
          actor,
          action: 'STAFF_PASSWORD_RESET',
          targetType: 'staff',
          targetId: id,
          summary: `Reset password for staff account "${existing.email ?? existing.fullName ?? existing.id}" and revoked active sessions`,
        },
        tx,
      );
    });
    return { ok: true };
  }
}

@ApiTags('staff')
@Controller('admin/staff')
@Roles('ADMIN')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  list(@Query() query: ListStaffQuery) {
    return this.staff.list(query);
  }

  @Post()
  create(@Body() dto: CreateStaffDto, @Req() req: AuthenticatedRequest) {
    return this.staff.create(dto, req.admin!);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.staff.get(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.staff.update(id, dto, req.admin!);
  }

  @Post(':id/activate')
  @HttpCode(200)
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.staff.setActive(id, true, req.admin!);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.staff.setActive(id, false, req.admin!);
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResetStaffPasswordDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.staff.resetPassword(id, dto, req.admin!);
  }
}

@ApiTags('staff')
@Controller('billing/pt-staff')
@Roles('ADMIN', 'STAFF')
export class BillingPtStaffController {
  constructor(private readonly staff: StaffService) {}

  /** Minimal read-only list of active PT-enabled STAFF accounts for Receipt Maker (scoped to self for PT Staff). */
  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  list(@Req() req: AuthenticatedRequest) {
    return this.staff.listPtEnabledForBilling(req.admin!);
  }
}

@Module({
  controllers: [StaffController, BillingPtStaffController, AdminsController],
  providers: [StaffService, AdminsService],
})
export class StaffModule {}
