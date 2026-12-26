import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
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
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';
import { MONEY_PATTERN, RATE_PATTERN } from '../common/money.js';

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
    @Req() req: AuthenticatedRequest,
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
    return this.prisma.withRetry(() =>
      this.prisma.catalogueItem.findMany({
        where: {
          ...(wantInactive ? {} : { active: true }),
          ...(onlyProducts
            ? {
                membershipPlan: { is: null },
                NOT: {
                  AND: [
                    { name: { startsWith: 'TEST - ' } },
                    {
                      OR: [
                        { name: { contains: 'membership', mode: 'insensitive' } },
                        {
                          name: {
                            contains: 'personal training',
                            mode: 'insensitive',
                          },
                        },
                      ],
                    },
                  ],
                },
              }
            : {}),
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: 'insensitive' } },
                  { description: { contains: search, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        include: {
          membershipPlan: {
            select: {
              id: true,
              planCode: true,
              durationValue: true,
              durationUnit: true,
              pricingType: true,
              displayOrder: true,
              archivedAt: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
    );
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
