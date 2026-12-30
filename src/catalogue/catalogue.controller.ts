import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Logger,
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
import {
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import { AuditService } from '../audit/audit.module.js';
import {
  AdminAuthGuard,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { DB_SCHEMA, isPrismaError, PrismaService } from '../database/prisma.service.js';
import type { RequestWithId } from '../common/http.js';
import { Prisma } from '../generated/prisma/client.js';
import type { DurationUnit, PricingType } from '../generated/prisma/enums.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';
import { Decimal, MONEY_PATTERN, RATE_PATTERN } from '../common/money.js';

const CATALOGUE_ITEMS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."catalogue_items"`);
const MEMBERSHIP_PLANS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."membership_plans"`);
const DEV_PERF_LOGS = process.env.NODE_ENV !== 'production';

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

class CreateCatalogueItemDto {
  /** Shown on receipts; unique across the catalogue. */
  /** Printed on receipts, so it must be drawable by the receipt fonts. */
  @IsString() @Length(1, 120) @ReceiptText() name: string;
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) description?: string;
  /** Rupees as a string, e.g. "1499" or "1499.50". */
  @Matches(MONEY_PATTERN, {
    message: 'price must be an amount like "1499" or "1499.50"',
  })
  price: string;
  /** GST rate in percent (0-100), only applied when GST mode is enabled. */
  @IsOptional()
  @Matches(RATE_PATTERN, {
    message: 'gstRate must be a percentage between 0 and 100',
  })
  gstRate?: string;
  /** HSN/SAC code printed on GST receipts. */
  @IsOptional() @Matches(/^\d{4,8}$/) sacCode?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class UpdateCatalogueItemDto extends PartialType(CreateCatalogueItemDto) {}

@ApiTags('catalogue')
@Controller('catalogue')
export class CatalogueController {
  private readonly log = new Logger('Catalogue');

  constructor(
    private readonly prisma: PrismaService,
    private readonly authGuard: AdminAuthGuard,
    private readonly audit: AuditService,
  ) {}

  /** Active items for billing; pass includeInactive=true (admin only) for management.
   *  Pass productsOnly=true to return only physical products (excludes membership plans
   *  and unlinked legacy temporary membership rows). */
  @Get()
  @Roles('ADMIN', 'STAFF')
  async list(
    @Req() req: AuthenticatedRequest & RequestWithId,
    @Query('includeInactive') includeInactive?: string,
    @Query('productsOnly') productsOnly?: string,
    @Query('q') q?: string,
  ) {
    const wantInactive = includeInactive === 'true';
    const onlyProducts = productsOnly === 'true';
    if (wantInactive) {
      const admin = req.admin ?? (await this.authGuard.resolveAdmin(req));
      if (admin?.role !== 'ADMIN') {
        throw new ForbiddenException('Admin access required');
      }
    }
    const search = q?.trim();
    const conditions: Prisma.Sql[] = [];
    if (!wantInactive) {
      conditions.push(Prisma.sql`c."active" = true`);
    }
    if (onlyProducts) {
      conditions.push(Prisma.sql`p."id" IS NULL`);
      conditions.push(Prisma.sql`NOT (
        c."name" LIKE 'TEST - %'
        AND (
          c."name" ILIKE '%membership%'
          OR c."name" ILIKE '%personal training%'
        )
      )`);
    }
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      conditions.push(
        Prisma.sql`(c."name" ILIKE ${pattern} ESCAPE '\\' OR c."description" ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    const whereClause = conditions.length
      ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
      : Prisma.empty;

    const startedAt = performance.now();
    // Single SQL LEFT JOIN replaces Prisma's two-query relation load.
    const rows = await this.prisma.withRetry(() =>
      this.prisma.$queryRaw<
        {
          id: string;
          name: string;
          description: string | null;
          price: string;
          gst_rate: string;
          sac_code: string | null;
          active: boolean;
          created_at: Date;
          updated_at: Date;
          plan_id: string | null;
          plan_code: string | null;
          plan_duration_value: number | null;
          plan_duration_unit: DurationUnit | null;
          plan_pricing_type: PricingType | null;
          plan_display_order: number | null;
          plan_archived_at: Date | null;
        }[]
      >`
        SELECT
          c."id",
          c."name",
          c."description",
          c."price"::text AS "price",
          c."gst_rate"::text AS "gst_rate",
          c."sac_code",
          c."active",
          c."created_at",
          c."updated_at",
          p."id" AS "plan_id",
          p."plan_code" AS "plan_code",
          p."duration_value" AS "plan_duration_value",
          p."duration_unit" AS "plan_duration_unit",
          p."pricing_type" AS "plan_pricing_type",
          p."display_order" AS "plan_display_order",
          p."archived_at" AS "plan_archived_at"
        FROM ${CATALOGUE_ITEMS_TABLE} AS c
        LEFT JOIN ${MEMBERSHIP_PLANS_TABLE} AS p ON p."catalogue_item_id" = c."id"
        ${whereClause}
        ORDER BY c."name" ASC`,
    );
    if (DEV_PERF_LOGS) {
      const dbMs = performance.now() - startedAt;
      if (dbMs >= 250) {
        const pool = this.prisma.poolStats();
        const reqPrefix = req.requestId ? `[${req.requestId}] ` : '';
        this.log.debug(
          `${reqPrefix}GET /catalogue db=${dbMs.toFixed(1)}ms rows=${rows.length} pool=${pool.totalCount}/${pool.idleCount}/${pool.waitingCount}`,
        );
      }
    }
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      price: new Decimal(r.price),
      gstRate: new Decimal(r.gst_rate),
      sacCode: r.sac_code,
      active: r.active,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      membershipPlan: r.plan_id
        ? {
            id: r.plan_id,
            planCode: r.plan_code!,
            durationValue: r.plan_duration_value!,
            durationUnit: r.plan_duration_unit!,
            pricingType: r.plan_pricing_type!,
            displayOrder: r.plan_display_order!,
            archivedAt: r.plan_archived_at,
          }
        : null,
    }));
  }

  @Post()
  @Roles('ADMIN')
  async create(
    @Body() dto: CreateCatalogueItemDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    try {
      const actor = req?.admin;
      return await this.prisma.$transaction(
        async (tx) => {
          const item = await tx.catalogueItem.create({ data: dto });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'CATALOGUE_CREATED',
                targetType: 'catalogue_item',
                targetId: item.id,
                summary: `Created catalogue item "${item.name}"`,
                metadata: {
                  name: item.name,
                  price: item.price.toString(),
                  active: item.active,
                },
              },
              tx,
            );
          }
          return item;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (isPrismaError(e, 'P2002'))
        throw new ConflictException('An item with this name already exists');
      throw e;
    }
  }

  /** Items are never deleted (receipts reference them); set active=false to retire one.
   *  Price changes apply to future receipts only — issued receipts keep their snapshot. */
  @Patch(':id')
  @Roles('ADMIN')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCatalogueItemDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    // PartialType makes fields optional, which in class-validator also lets null through.
    const cleared = (['name', 'price', 'gstRate', 'active'] as const).filter(
      (k) => dto[k] === null,
    );
    if (cleared.length) {
      throw new BadRequestException(`${cleared.join(', ')} cannot be null`);
    }
    const actor = req?.admin;
    const changedFields = Object.keys(dto).filter(
      (k) => dto[k as keyof UpdateCatalogueItemDto] !== undefined,
    );
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const previous = await tx.catalogueItem.findUnique({
            where: { id },
            select: { price: true, active: true },
          });
          const updated = await tx.catalogueItem.update({
            where: { id },
            data: dto,
            include: {
              membershipPlan: {
                select: { id: true, archivedAt: true, pricingType: true },
              },
            },
          });
          if (updated.membershipPlan) {
            if (updated.membershipPlan.archivedAt && dto.active === true) {
              throw new ConflictException(
                'Restore the archived membership plan instead of activating its catalogue item directly',
              );
            }
            if (dto.price !== undefined && Number(dto.price) <= 0) {
              throw new BadRequestException(
                updated.membershipPlan.pricingType === 'VARIABLE'
                  ? 'Price per section must be greater than 0'
                  : 'Fixed plans require a price above 0',
              );
            }
            await tx.membershipPlan.update({
              where: { id: updated.membershipPlan.id },
              data: {
                ...(dto.name !== undefined ? { name: updated.name } : {}),
                ...(dto.description !== undefined
                  ? { description: updated.description }
                  : {}),
                ...(dto.price !== undefined ? { price: updated.price } : {}),
                ...(dto.active !== undefined && !updated.membershipPlan.archivedAt
                  ? { active: updated.active }
                  : {}),
              },
            });
          }
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'CATALOGUE_UPDATED',
                targetType: 'catalogue_item',
                targetId: updated.id,
                summary: `Updated catalogue item "${updated.name}"`,
                metadata: {
                  name: updated.name,
                  changedFields,
                  ...(previous
                    ? {
                        previousPrice: previous.price.toString(),
                        previousActive: previous.active,
                      }
                    : {}),
                  price: updated.price.toString(),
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
      if (isPrismaError(e, 'P2025'))
        throw new NotFoundException('Catalogue item not found');
      if (isPrismaError(e, 'P2002'))
        throw new ConflictException('An item with this name already exists');
      throw e;
    }
  }
}

@Module({ controllers: [CatalogueController] })
export class CatalogueModule {}
