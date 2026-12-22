import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  PayloadTooLargeException,
  Post,
  Put,
  Query,
  StreamableFile,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
} from 'class-validator';
import {
  DISPLAY_PHONE_PATTERN,
  PHONE_PATTERN,
} from '../common/phone.js';
import { Roles } from '../auth/auth.guard.js';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { AssetKind, MemberIdYearMode } from '../generated/prisma/enums.js';
import { formatMemberId, memberIdScopeKey } from '../members/member-id.js';
import { assertDrawableImage } from '../receipts/receipt-pdf.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';
import { StorageService } from '../storage/storage.service.js';

export { PHONE_PATTERN };
const DISPLAY_PHONE = DISPLAY_PHONE_PATTERN;
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Format plus the GSTN check character (catches typos; it does not prove registration). */
export function isValidGstin(gstin: string): boolean {
  if (!GSTIN_PATTERN.test(gstin)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GSTIN_CHARS.indexOf(gstin[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === gstin[14];
}

const IsGstin = () =>
  ValidateBy({
    name: 'isGstin',
    validator: {
      validate: (v) => typeof v === 'string' && isValidGstin(v),
      defaultMessage: () => 'gstin must be a valid 15-character GSTIN',
    },
  });

class GymSettingsDto {
  @IsString() @Length(1, 120) @ReceiptText() businessName: string;
  /** Printed as written; line breaks are kept. */
  @IsString() @Length(1, 500) @ReceiptText(true) address: string;
  @IsOptional() @IsString() @Length(1, 80) @ReceiptText() city?: string;
  @IsOptional() @IsString() @Length(1, 80) @ReceiptText() state?: string;
  @IsOptional() @Matches(/^[A-Za-z0-9 -]{3,12}$/) pinCode?: string;
  @IsOptional()
  @Matches(DISPLAY_PHONE, {
    message: 'phone must be 10-15 digits, optionally with + ( ) spaces or -',
  })
  phone?: string;
  @IsOptional() @IsEmail() @MaxLength(160) @ReceiptText() email?: string;
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) headerText?: string;
  @IsOptional() @IsString() @MaxLength(120) @ReceiptText() receiptHeading?: string;
  /** 1-4 characters keeps "PREF/26-27/00001" within GST's 16-character invoice number limit. */
  @Matches(/^[A-Z0-9]{1,4}$/, {
    message: 'receiptPrefix must be 1-4 uppercase letters or digits',
  })
  receiptPrefix: string;
  /** Printed centred; line breaks are kept. */
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) receiptFooter?: string;
  @IsOptional() @IsString() @Length(1, 60) @ReceiptText() validityLabel?: string;
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) thankYouMessage?: string;
  @IsOptional() @IsBoolean() showLogo?: boolean;
  /** Leave false until the GST registration has been verified (see docs/GST.md). */
  @IsBoolean() gstEnabled: boolean;
  @IsOptional() @IsGstin() gstin?: string;
  @IsOptional() @IsString() @Length(1, 120) @ReceiptText() gstLegalName?: string;
  /** Whether catalogue prices already include GST (only used when gstEnabled). */
  @IsBoolean() pricesIncludeGst: boolean;
  @IsOptional() @Type(() => Number) @IsIn([80, 100, 120]) paperWidthMm?: number;
  @IsOptional()
  @Matches(/^[A-Za-z0-9]{1,12}$/, {
    message: 'memberIdPrefix must be 1-12 letters or digits',
  })
  memberIdPrefix?: string;
  @IsOptional()
  @IsIn(['', '-', '/', '_'])
  memberIdSeparator?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(3) @Max(8)
  memberIdDigits?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(999999)
  memberIdStartNumber?: number;
  @IsOptional() @IsEnum(MemberIdYearMode)
  memberIdYearMode?: MemberIdYearMode;
}

class PaperSettingsDto {
  @Type(() => Number) @IsIn([80, 100, 120]) paperWidthMm: number;
}

class MemberIdConfigDto {
  @Matches(/^[A-Za-z0-9]{1,12}$/, {
    message: 'memberIdPrefix must be 1-12 letters or digits',
  })
  memberIdPrefix: string;
  @IsIn(['', '-', '/', '_'])
  memberIdSeparator: string;
  @Type(() => Number) @IsInt() @Min(3) @Max(8)
  memberIdDigits: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(999999)
  memberIdStartNumber: number;
  @IsEnum(MemberIdYearMode)
  memberIdYearMode: MemberIdYearMode;
}

class MemberIdPreviewQuery {
  @IsOptional() @Matches(/^[A-Za-z0-9]{1,12}$/) prefix?: string;
  @IsOptional() @IsIn(['', '-', '/', '_']) separator?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(3) @Max(8) digits?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(999999)
  startNumber?: number;
  @IsOptional() @IsEnum(MemberIdYearMode) yearMode?: MemberIdYearMode;
}

class AssetKindQuery {
  @IsEnum(AssetKind) kind: AssetKind;
}

function assetUrlFor(
  asset: { id: string; publicUrl: string | null } | null | undefined,
): string | null {
  if (!asset) return null;
  return asset.publicUrl || `/assets/${asset.id}`;
}

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  private async getWithAssets() {
    const { settings, assets } = await this.prisma.withRetry(async () => {
      const settings = await this.prisma.gymSettings.findUnique({
        where: { id: 1 },
      });
      if (!settings) {
        return { settings: null, assets: [] as { id: string; publicUrl: string | null }[] };
      }
      const assetIds = [
        ...new Set(
          [
            settings.logoAssetId,
            settings.headerImageAssetId,
            settings.receiptAssetId,
          ].filter((id): id is string => Boolean(id)),
        ),
      ];
      // Fetch referenced media assets in one query only when configured, avoiding
      // unnecessary parallel pool queries on Prisma's relation loader.
      const assets = assetIds.length
        ? await this.prisma.mediaAsset.findMany({
            where: { id: { in: assetIds } },
            select: { id: true, publicUrl: true },
          })
        : [];
      return { settings, assets };
    });
    if (!settings) {
      throw new NotFoundException('Gym settings have not been configured yet');
    }
    const byId = new Map(assets.map((a) => [a.id, a]));
    return {
      ...settings,
      logoUrl:
        assetUrlFor(
          settings.logoAssetId ? byId.get(settings.logoAssetId) : undefined,
        ) ?? (settings.logoSha256 ? `/logos/${settings.logoSha256}` : null),
      headerImageUrl: assetUrlFor(
        settings.headerImageAssetId
          ? byId.get(settings.headerImageAssetId)
          : undefined,
      ),
      receiptAssetUrl: assetUrlFor(
        settings.receiptAssetId ? byId.get(settings.receiptAssetId) : undefined,
      ),
      storageMode: this.storage.usesObjectStorage ? 's3' : 'postgres',
    };
  }

  /** Business details printed on receipts. 404 until configured. */
  @Get()
  @Roles('ADMIN', 'STAFF')
  get() {
    return this.getWithAssets();
  }

  /** Creates or replaces the business details. Affects only receipts issued afterwards. */
  @Put()
  @Roles('ADMIN')
  async put(@Body() dto: GymSettingsDto) {
    if (dto.gstEnabled && (!dto.gstin || !dto.gstLegalName)) {
      throw new BadRequestException(
        'GST mode needs the verified GSTIN and legal name',
      );
    }
    if (dto.gstEnabled) {
      // Every item must be ready to print on a tax invoice (docs/GST.md).
      const missing = await this.prisma.catalogueItem.findMany({
        where: { active: true, sacCode: null },
        select: { name: true },
      });
      if (missing.length) {
        throw new BadRequestException(
          `Add a SAC code to these items before enabling GST: ${missing.map((i) => i.name).join(', ')}`,
        );
      }
    }
    // PUT replaces the whole record, so omitted optional fields are cleared.
    const data = {
      businessName: dto.businessName,
      address: dto.address,
      city: dto.city?.trim() || null,
      state: dto.state?.trim() || null,
      pinCode: dto.pinCode?.trim() || null,
      phone: dto.phone ?? null,
      email: dto.email?.trim() || null,
      headerText: dto.headerText?.trim() || null,
      receiptHeading: dto.receiptHeading?.trim() || null,
      receiptPrefix: dto.receiptPrefix,
      receiptFooter: dto.receiptFooter ?? null,
      validityLabel: dto.validityLabel?.trim() || 'MEMBERSHIP VALID THRU',
      thankYouMessage: dto.thankYouMessage?.trim() || null,
      showLogo: dto.showLogo ?? true,
      gstEnabled: dto.gstEnabled,
      pricesIncludeGst: dto.pricesIncludeGst,
      gstin: dto.gstin ?? null,
      gstLegalName: dto.gstLegalName ?? null,
      ...(dto.paperWidthMm !== undefined
        ? { paperWidthMm: dto.paperWidthMm }
        : {}),
      ...(dto.memberIdPrefix !== undefined
        ? { memberIdPrefix: dto.memberIdPrefix.trim().toUpperCase() }
        : {}),
      ...(dto.memberIdSeparator !== undefined
        ? { memberIdSeparator: dto.memberIdSeparator }
        : {}),
      ...(dto.memberIdDigits !== undefined
        ? { memberIdDigits: dto.memberIdDigits }
        : {}),
      ...(dto.memberIdStartNumber !== undefined
        ? { memberIdStartNumber: dto.memberIdStartNumber }
        : {}),
      ...(dto.memberIdYearMode !== undefined
        ? { memberIdYearMode: dto.memberIdYearMode }
        : {}),
    };
    await this.prisma.gymSettings.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
    return this.getWithAssets();
  }

  /** Updates default receipt thermal paper width (80 / 100 / 120 mm) for future receipts. */
  @Put('paper')
  @Roles('ADMIN')
  async putPaper(@Body() dto: PaperSettingsDto) {
    try {
      await this.prisma.gymSettings.update({
        where: { id: 1 },
        data: { paperWidthMm: dto.paperWidthMm },
      });
      return this.getWithAssets();
    } catch (e) {
      if (isPrismaError(e, 'P2025')) {
        throw new NotFoundException('Gym settings have not been configured yet');
      }
      throw e;
    }
  }

  /** Updates Member ID generation format for future members (existing Member IDs stay untouched). */
  @Put('member-id')
  @Roles('ADMIN')
  async putMemberIdConfig(@Body() dto: MemberIdConfigDto) {
    try {
      await this.prisma.gymSettings.update({
        where: { id: 1 },
        data: {
          memberIdPrefix: dto.memberIdPrefix.trim().toUpperCase(),
          memberIdSeparator: dto.memberIdSeparator,
          memberIdDigits: dto.memberIdDigits,
          memberIdStartNumber: dto.memberIdStartNumber,
          memberIdYearMode: dto.memberIdYearMode,
        },
      });
      return this.getWithAssets();
    } catch (e) {
      if (isPrismaError(e, 'P2025')) {
        throw new NotFoundException('Gym settings have not been configured yet');
      }
      throw e;
    }
  }

  /** Live format preview for Admin Settings; does not consume a Member ID. */
  @Get('member-id/preview')
  @Roles('ADMIN')
  async previewMemberId(@Query() q: MemberIdPreviewQuery) {
    return this.prisma.withRetry(async () => {
      const s = await this.prisma.gymSettings.findUnique({
        where: { id: 1 },
      });
      const fmt = {
        prefix: (q.prefix ?? s?.memberIdPrefix ?? 'BNB').trim().toUpperCase(),
        separator: q.separator ?? s?.memberIdSeparator ?? '-',
        digits: q.digits ?? s?.memberIdDigits ?? 4,
        startNumber: q.startNumber ?? s?.memberIdStartNumber ?? 1,
        yearMode: q.yearMode ?? s?.memberIdYearMode ?? MemberIdYearMode.NONE,
      };
      const scopeKey = memberIdScopeKey(fmt.yearMode);
      const counter = await this.prisma.memberIdCounter.findUnique({
        where: { scopeKey },
      });
      const nextSequence = counter
        ? Math.max(counter.lastNumber + 1, fmt.startNumber)
        : fmt.startNumber;
      return {
        sample: formatMemberId(fmt, nextSequence),
        nextSequence,
        scopeKey,
      };
    });
  }

  /** Sets the logo printed on receipts issued from now on. Body: the PNG or JPEG file itself. */
  @Put('logo')
  @Roles('ADMIN')
  // Logos are kept forever (receipts point at them), so uploads are rationed.
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @ApiConsumes('image/png', 'image/jpeg')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  async putLogo(@Body() body: Buffer) {
    if (Buffer.isBuffer(body) && body.length > 204_800) {
      throw new PayloadTooLargeException('Logo must be 200 KB or smaller');
    }
    const contentType = Buffer.isBuffer(body) ? imageType(body) : undefined;
    if (!contentType) {
      throw new UnsupportedMediaTypeException(
        'Send the logo as a PNG or JPEG of at most 2000 x 2000 pixels and 200 KB',
      );
    }
    try {
      assertDrawableImage(body);
    } catch {
      throw new BadRequestException('The logo image could not be read');
    }
    const settings = await this.prisma.gymSettings.findUnique({
      where: { id: 1 },
      select: { id: true },
    });
    if (!settings) {
      throw new ConflictException('Save the gym details before adding a logo');
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    // Logos are immutable and shared by hash, so an identical upload is a no-op insert.
    await this.prisma.logo.createMany({
      data: [{ sha256, contentType, data: new Uint8Array(body) }],
      skipDuplicates: true,
    });
    await this.prisma.gymSettings.update({
      where: { id: 1 },
      data: { logoSha256: sha256, logoAssetId: null },
    });
    return this.getWithAssets();
  }

  /** Stops printing a logo on new receipts. Receipts already issued keep theirs. */
  @Delete('logo')
  @Roles('ADMIN')
  async deleteLogo() {
    try {
      await this.prisma.gymSettings.update({
        where: { id: 1 },
        data: { logoSha256: null, logoAssetId: null },
      });
      return this.getWithAssets();
    } catch (e) {
      if (isPrismaError(e, 'P2025'))
        throw new NotFoundException(
          'Gym settings have not been configured yet',
        );
      throw e;
    }
  }
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Largest logo side in pixels: pdfkit decodes PNGs and browsers decode both in memory. */
const MAX_SIDE = 2000;

/** Width and height from a JPEG's start-of-frame segment. */
function jpegSize(data: Buffer): [number, number] | undefined {
  let i = 2;
  while (i + 9 < data.length && data[i] === 0xff) {
    const marker = data[i + 1];
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)];
    }
    i += 2 + data.readUInt16BE(i + 2);
  }
}

/** The image type from the file's own bytes; the Content-Type header is not trusted. */
function imageType(data: Buffer): 'image/png' | 'image/jpeg' | undefined {
  if (data.length > 24 && data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    // IHDR width and height, so a tiny file cannot expand into a huge bitmap.
    const [width, height] = [data.readUInt32BE(16), data.readUInt32BE(20)];
    return width <= MAX_SIDE && height <= MAX_SIDE ? 'image/png' : undefined;
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    const size = jpegSize(data);
    return size && size[0] <= MAX_SIDE && size[1] <= MAX_SIDE
      ? 'image/jpeg'
      : undefined;
  }
}

@ApiTags('settings')
@Controller('admin/assets')
@Roles('ADMIN')
export class AdminAssetsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /** Upload PNG, JPG, JPEG, or WebP for LOGO, HEADER_IMAGE, or RECEIPT_ASSET. */
  @Post()
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @ApiConsumes('image/png', 'image/jpeg', 'image/webp')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  async upload(@Query() query: AssetKindQuery, @Body() body: Buffer) {
    const validated = await this.storage.validateImage(body);
    const settings = await this.prisma.gymSettings.findUnique({
      where: { id: 1 },
      select: { id: true },
    });
    if (!settings) {
      throw new ConflictException('Save business details before uploading');
    }
    const stored = await this.storage.putObject(
      query.kind,
      validated.sha256,
      validated.contentType,
      body,
    );
    const asset = await this.prisma.mediaAsset.create({
      data: {
        sha256: validated.sha256,
        kind: query.kind,
        contentType: validated.contentType,
        sizeBytes: validated.sizeBytes,
        storageProvider: stored.storageProvider,
        storageKey: stored.storageKey,
        publicUrl: stored.publicUrl,
        data: stored.data,
      },
      select: {
        id: true,
        kind: true,
        contentType: true,
        sizeBytes: true,
        storageProvider: true,
        publicUrl: true,
      },
    });
    const patch =
      query.kind === AssetKind.LOGO
        ? { logoAssetId: asset.id, logoSha256: null }
        : query.kind === AssetKind.HEADER_IMAGE
          ? { headerImageAssetId: asset.id }
          : { receiptAssetId: asset.id };
    await this.prisma.gymSettings.update({ where: { id: 1 }, data: patch });
    return {
      ...asset,
      url: asset.publicUrl || `/assets/${asset.id}`,
    };
  }

  /** Unlinks an asset slot from new receipts while keeping historical asset records intact. */
  @Delete(':kind')
  async remove(@Param('kind') kindRaw: string) {
    if (!Object.values(AssetKind).includes(kindRaw as AssetKind)) {
      throw new BadRequestException(
        'kind must be LOGO, HEADER_IMAGE, or RECEIPT_ASSET',
      );
    }
    const kind = kindRaw as AssetKind;
    const patch =
      kind === AssetKind.LOGO
        ? { logoAssetId: null, logoSha256: null }
        : kind === AssetKind.HEADER_IMAGE
          ? { headerImageAssetId: null }
          : { receiptAssetId: null };
    try {
      await this.prisma.gymSettings.update({ where: { id: 1 }, data: patch });
      return { ok: true };
    } catch (e) {
      if (isPrismaError(e, 'P2025')) {
        throw new NotFoundException('Gym settings have not been configured yet');
      }
      throw e;
    }
  }
}

@ApiTags('settings')
@Controller('assets')
export class AssetsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  @Get(':id')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const asset = await this.prisma.withRetry(() =>
      this.prisma.mediaAsset.findUnique({ where: { id } }),
    );
    if (!asset) throw new NotFoundException('Asset not found');
    const buffer =
      asset.storageProvider === 's3'
        ? await this.storage.getObject(asset.storageKey)
        : asset.data
          ? Buffer.from(asset.data)
          : null;
    if (!buffer) throw new NotFoundException('Asset data not found');
    return new StreamableFile(buffer, { type: asset.contentType });
  }
}

@ApiTags('settings')
@Controller('logos')
export class LogosController {
  constructor(private readonly prisma: PrismaService) {}

  /** A logo by the hash in settings or a receipt's issuer. Content never changes, so it caches. */
  @Get(':sha256')
  @ApiProduces('image/png', 'image/jpeg')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin') // shown in <img> on the web app's origin
  async get(@Param('sha256') sha256: string) {
    const logo = /^[0-9a-f]{64}$/.test(sha256)
      ? await this.prisma.withRetry(() =>
          this.prisma.logo.findUnique({ where: { sha256 } }),
        )
      : null;
    if (!logo) throw new NotFoundException('Logo not found');
    return new StreamableFile(Buffer.from(logo.data), {
      type: logo.contentType,
    });
  }
}

@Module({
  controllers: [
    SettingsController,
    AdminAssetsController,
    AssetsController,
    LogosController,
  ],
})
export class SettingsModule {}
