import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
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
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { unsupportedCharacters } from '../receipts/receipt-fonts.js';
import { MONEY_PATTERN, RATE_PATTERN } from '../common/money.js';

class CreateCatalogueItemDto {
  /** Shown on receipts; unique across the catalogue. */
  @IsString() @Length(1, 120) name: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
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

/** Item names are printed on receipts, so they must be drawable by the receipt fonts. */
function assertPrintableName(name: string | undefined) {
  const missing = name ? unsupportedCharacters(name) : [];
  if (missing.length) {
    throw new BadRequestException(
      `name contains characters the receipt cannot print: ${missing.join(' ')}`,
    );
  }
}

@ApiTags('catalogue')
@Controller('catalogue')
export class CatalogueController {
  constructor(private readonly prisma: PrismaService) {}

  /** Active items for billing; pass includeInactive=true to manage the full list. */
  @Get()
  list(@Query('includeInactive') includeInactive?: string) {
    return this.prisma.catalogueItem.findMany({
      where: includeInactive === 'true' ? {} : { active: true },
      orderBy: { name: 'asc' },
    });
  }

  @Post()
  async create(@Body() dto: CreateCatalogueItemDto) {
    assertPrintableName(dto.name);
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
    assertPrintableName(dto.name);
    try {
      return await this.prisma.catalogueItem.update({
        where: { id },
        data: dto,
      });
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
