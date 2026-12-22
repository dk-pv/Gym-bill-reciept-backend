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
  async create(@Body() dto: CreateCatalogueItemDto) {
    try {
      return await this.prisma.catalogueItem.create({ data: dto });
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
  ) {
    // PartialType makes fields optional, which in class-validator also lets null through.
    const cleared = (['name', 'price', 'gstRate', 'active'] as const).filter(
      (k) => dto[k] === null,
    );
    if (cleared.length) {
      throw new BadRequestException(`${cleared.join(', ')} cannot be null`);
    }
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const updated = await tx.catalogueItem.update({
            where: { id },
            data: dto,
            include: { membershipPlan: { select: { id: true, archivedAt: true } } },
          });
          if (updated.membershipPlan) {
            if (updated.membershipPlan.archivedAt && dto.active === true) {
              throw new ConflictException(
                'Restore the archived membership plan instead of activating its catalogue item directly',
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
