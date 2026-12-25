import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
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
import { ApiTags, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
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
  AdminAuthGuard,
  type AuthenticatedAdmin,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { MONEY_PATTERN } from '../common/money.js';
import { DurationUnit, PricingType } from '../generated/prisma/enums.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';

const PLAN_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,29}$/;

class CreateMembershipPlanDto {
  @IsOptional()
  @IsString()
  @Matches(PLAN_CODE_PATTERN, {
    message:
      'planCode must be 2-30 uppercase letters, digits, hyphens or underscores',
  })
  planCode?: string;

  @IsString() @Length(1, 120) @ReceiptText() name: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @ReceiptText(true)
  description?: string;

  @Type(() => Number) @IsInt() @Min(1) @Max(3650) durationValue: number;

  @IsEnum(DurationUnit) durationUnit: DurationUnit;

  @IsEnum(PricingType) pricingType: PricingType;

  @Matches(MONEY_PATTERN, {
    message: 'price must be an amount like "4000" or "4000.00"',
  })
  price: string;

  @IsOptional() @IsBoolean() active?: boolean;

  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(9999)
  displayOrder?: number;
}

class UpdateMembershipPlanDto extends PartialType(CreateMembershipPlanDto) {}

@Injectable()
export class PlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  list(opts: { includeInactive: boolean; includeArchived: boolean }) {
    return this.prisma.withRetry(() =>
      this.prisma.membershipPlan.findMany({
        where: {
          ...(opts.includeInactive ? {} : { active: true }),
          ...(opts.includeArchived ? {} : { archivedAt: null }),
        },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
    );
  }

  private async generatePlanCode(name: string): Promise<string> {
    const cleaned = name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24);
    const base =
      cleaned.length >= 2 ? cleaned : `PLAN_${Date.now().toString(36).toUpperCase()}`;
    let candidate = base;
    for (let n = 2; n <= 99; n++) {
      const exists = await this.prisma.membershipPlan.findUnique({
        where: { planCode: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
      const suffix = `_${n}`;
      candidate = `${base.slice(0, 30 - suffix.length)}${suffix}`;
    }
    return `PLAN_${Date.now().toString(36).toUpperCase()}`.slice(0, 30);
  }

  async create(dto: CreateMembershipPlanDto, actor?: AuthenticatedAdmin) {
    const name = dto.name.trim();
    const planCode = dto.planCode
      ? dto.planCode.trim().toUpperCase()
      : await this.generatePlanCode(name);
    const description = dto.description?.trim() || null;
    if (dto.pricingType === PricingType.FIXED && Number(dto.price) <= 0) {
      throw new BadRequestException('Fixed plans require a price above 0');
    }
    if (dto.pricingType === PricingType.VARIABLE && Number(dto.price) <= 0) {
      throw new BadRequestException('Price per section must be greater than 0');
    }
    const active = dto.active ?? true;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const item = await tx.catalogueItem.create({
            data: {
              name,
              description,
              price: dto.price,
              gstRate: '0',
              sacCode: '999723',
              active,
            },
          });
          const plan = await tx.membershipPlan.create({
            data: {
              planCode,
              name,
              description,
              durationValue: dto.durationValue,
              durationUnit: dto.durationUnit,
              pricingType: dto.pricingType,
              price: dto.price,
              active,
              displayOrder: dto.displayOrder ?? 0,
              catalogueItemId: item.id,
            },
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'PLAN_CREATED',
                targetType: 'membership_plan',
                targetId: plan.id,
                summary: `Created membership plan ${plan.planCode} (${plan.name})`,
                metadata: {
                  planCode: plan.planCode,
                  pricingType: plan.pricingType,
                  price: plan.price.toString(),
                  active: plan.active,
                },
              },
              tx,
            );
          }
          return plan;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException(
          'A membership plan or catalogue item with this code or name already exists',
        );
      }
      throw e;
    }
  }

  async update(
    id: string,
    dto: UpdateMembershipPlanDto,
    actor?: AuthenticatedAdmin,
  ) {
    const existing = await this.prisma.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Membership plan not found');

    const cleared = (
      ['planCode', 'name', 'durationValue', 'durationUnit', 'pricingType', 'price', 'active', 'displayOrder'] as const
    ).filter((k) => dto[k] === null);
    if (cleared.length) {
      throw new BadRequestException(`${cleared.join(', ')} cannot be null`);
    }

    const pricingType = dto.pricingType ?? existing.pricingType;
    const price = dto.price ?? existing.price.toString();
    if (pricingType === PricingType.FIXED && Number(price) <= 0) {
      throw new BadRequestException('Fixed plans require a price above 0');
    }
    if (
      pricingType === PricingType.VARIABLE &&
      dto.price !== undefined &&
      Number(price) <= 0
    ) {
      throw new BadRequestException('Price per section must be greater than 0');
    }

    const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
    const nextDesc =
      dto.description !== undefined ? dto.description?.trim() || null : existing.description;
    const nextActive =
      existing.archivedAt !== null
        ? false
        : (dto.active ?? existing.active);
    const changedFields = Object.keys(dto).filter(
      (k) => dto[k as keyof UpdateMembershipPlanDto] !== undefined,
    );

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Keep linked CatalogueItem synchronized so quoting and billing always use
          // one source of truth without altering historical receipt_items snapshots.
          await tx.catalogueItem.update({
            where: { id: existing.catalogueItemId },
            data: {
              name: nextName,
              description: nextDesc,
              price,
              active: nextActive,
            },
          });
          const updated = await tx.membershipPlan.update({
            where: { id },
            data: {
              ...(dto.planCode !== undefined
                ? { planCode: dto.planCode.trim().toUpperCase() }
                : {}),
              name: nextName,
              description: nextDesc,
              ...(dto.durationValue !== undefined
                ? { durationValue: dto.durationValue }
                : {}),
              ...(dto.durationUnit !== undefined
                ? { durationUnit: dto.durationUnit }
                : {}),
              pricingType,
              price,
              active: nextActive,
              ...(dto.displayOrder !== undefined
                ? { displayOrder: dto.displayOrder }
                : {}),
            },
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'PLAN_UPDATED',
                targetType: 'membership_plan',
                targetId: updated.id,
                summary: `Updated membership plan ${updated.planCode} (${updated.name})`,
                metadata: {
                  planCode: updated.planCode,
                  changedFields,
                  previousPrice: existing.price.toString(),
                  price: updated.price.toString(),
                  previousActive: existing.active,
                  active: updated.active,
                },
              },
              tx,
            );
          }
          return updated;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        throw new ConflictException(
          'A membership plan or catalogue item with this code or name already exists',
        );
      }
      throw e;
    }
  }

  async archive(id: string, actor?: AuthenticatedAdmin) {
    const existing = await this.prisma.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Membership plan not found');
    return this.prisma.$transaction(
      async (tx) => {
        await tx.catalogueItem.update({
          where: { id: existing.catalogueItemId },
          data: { active: false },
        });
        const archived = await tx.membershipPlan.update({
          where: { id },
          data: { active: false, archivedAt: existing.archivedAt ?? new Date() },
        });
        if (actor) {
          await this.audit.record(
            {
              actor,
              action: 'PLAN_ARCHIVED',
              targetType: 'membership_plan',
              targetId: archived.id,
              summary: `Archived membership plan ${archived.planCode} (${archived.name})`,
              metadata: { planCode: archived.planCode },
            },
            tx,
          );
        }
        return archived;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
  }

  async restore(id: string, actor?: AuthenticatedAdmin) {
    const existing = await this.prisma.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Membership plan not found');
    return this.prisma.$transaction(
      async (tx) => {
        await tx.catalogueItem.update({
          where: { id: existing.catalogueItemId },
          data: { active: true },
        });
        const restored = await tx.membershipPlan.update({
          where: { id },
          data: { active: true, archivedAt: null },
        });
        if (actor) {
          await this.audit.record(
            {
              actor,
              action: 'PLAN_RESTORED',
              targetType: 'membership_plan',
              targetId: restored.id,
              summary: `Restored membership plan ${restored.planCode} (${restored.name})`,
              metadata: { planCode: restored.planCode },
            },
            tx,
          );
        }
        return restored;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
  }
}

@ApiTags('plans')
@Controller('plans')
export class PlansController {
  constructor(
    private readonly plans: PlansService,
    private readonly authGuard: AdminAuthGuard,
  ) {}

  @Get()
  @Roles('ADMIN', 'STAFF')
  async list(
    @Req() req: AuthenticatedRequest,
    @Query('includeInactive') includeInactive?: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const wantInactive = includeInactive === 'true';
    const wantArchived = includeArchived === 'true';
    if (wantInactive || wantArchived) {
      const admin = req.admin ?? (await this.authGuard.resolveAdmin(req));
      if (admin?.role !== 'ADMIN') {
        throw new ForbiddenException('Admin access required');
      }
    }
    return this.plans.list({
      includeInactive: wantInactive,
      includeArchived: wantArchived,
    });
  }

  @Post()
  @Roles('ADMIN')
  create(
    @Body() dto: CreateMembershipPlanDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.plans.create(dto, req?.admin);
  }

  @Patch(':id')
  @Roles('ADMIN')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMembershipPlanDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.plans.update(id, dto, req?.admin);
  }

  @Post(':id/archive')
  @Roles('ADMIN')
  @HttpCode(200)
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.plans.archive(id, req?.admin);
  }

  @Post(':id/restore')
  @Roles('ADMIN')
  @HttpCode(200)
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.plans.restore(id, req?.admin);
  }
}

@Module({
  controllers: [PlansController],
  providers: [PlansService],
  exports: [PlansService],
})
export class PlansModule {}
