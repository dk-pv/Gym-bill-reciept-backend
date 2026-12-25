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
import { type AuthenticatedRequest, Roles } from '../auth/auth.guard.js';
import { AuthService } from '../auth/auth.service.js';
import {
  STRONG_PASSWORD_MESSAGE,
  STRONG_PASSWORD_PATTERN,
} from '../common/password.js';
import {
  IsInternationalPhone,
  normalizeInternationalPhone,
} from '../common/phone.js';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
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
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { createdReceipts: true } },
} as const;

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

  async create(dto: CreateStaffDto, actor: NonNullable<AuthenticatedRequest['admin']>) {
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match.');
    }
    const email = dto.email.trim().toLowerCase();
    const fullName = dto.fullName.trim();
    const mobile = dto.mobile ? normalizeInternationalPhone(dto.mobile) : null;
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
    const existing = await this.prisma.adminUser.findFirst({
      where: { id, role: 'STAFF' },
    });
    if (!existing) throw new NotFoundException('Staff account not found');

    try {
      return await this.prisma.$transaction(async (tx) => {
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
        const updated = await tx.adminUser.update({
          where: { id },
          data: {
            ...(dto.fullName !== undefined
              ? { fullName: dto.fullName.trim() }
              : {}),
            ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            ...(dto.mobile !== undefined
              ? {
                  mobile: dto.mobile
                    ? normalizeInternationalPhone(dto.mobile)
                    : null,
                }
              : {}),
          },
          select: STAFF_SELECT,
        });
        await this.audit.record(
          {
            actor,
            action: 'STAFF_UPDATED',
            targetType: 'staff',
            targetId: updated.id,
            summary: `Updated staff account "${updated.email ?? updated.fullName ?? updated.id}"`,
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

@Module({
  controllers: [StaffController, AdminsController],
  providers: [StaffService, AdminsService],
})
export class StaffModule {}
