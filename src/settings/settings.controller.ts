import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  Logger,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  StreamableFile,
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
import type { RequestWithId } from '../common/http.js';
import { AuditService } from '../audit/audit.module.js';
import {
  type AuthenticatedAdmin,
  type AuthenticatedRequest,
  Roles,
} from '../auth/auth.guard.js';
import { DB_SCHEMA, isPrismaError, PrismaService } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import type { GymSettings } from '../generated/prisma/client.js';
import { AssetKind, MemberIdYearMode } from '../generated/prisma/enums.js';
import { formatMemberId, memberIdScopeKey } from '../members/member-id.js';
import { assertDrawableImage } from '../receipts/receipt-pdf.js';
import { Decimal, MONEY_PATTERN } from '../common/money.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';
import { StorageService } from '../storage/storage.service.js';

const GYM_SETTINGS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."gym_settings"`);
const MEDIA_ASSETS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."media_assets"`);
const DEV_PERF_LOGS = process.env.NODE_ENV !== 'production';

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
  @IsOptional() @Type(() => Number) @IsInt() @Min(50) @Max(180)
  logoSizePercent?: number;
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

class PersonalTrainingSettingsDto {
  @IsBoolean() ptEnabled: boolean;
  @IsOptional()
  @Matches(MONEY_PATTERN, {
    message: 'ptRatePerSession must be an amount like "300" or "300.00"',
  })
  ptRatePerSession?: string;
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
  private readonly log = new Logger('Settings');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  private async formatSettingsWithAssets(settings: GymSettings) {
    const assetIds = [
      ...new Set(
        [
          settings.logoAssetId,
          settings.headerImageAssetId,
          settings.receiptAssetId,
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    const assets = assetIds.length
      ? await this.prisma.withRetry(() =>
          this.prisma.mediaAsset.findMany({
            where: { id: { in: assetIds } },
            select: { id: true, publicUrl: true },
          }),
        )
      : [];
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

  private async getWithAssets(requestId?: string) {
    const startedAt = performance.now();
    // Single SQL LEFT JOIN fetches gym_settings and all referenced asset URLs in one round trip.
    const [row] = await this.prisma.withRetry(() =>
      this.prisma.$queryRaw<
        {
          id: number;
          business_name: string;
          address: string;
          city: string | null;
          state: string | null;
          pin_code: string | null;
          phone: string | null;
          email: string | null;
          header_text: string | null;
          logo_sha256: string | null;
          logo_asset_id: string | null;
          header_image_asset_id: string | null;
          receipt_asset_id: string | null;
          show_logo: boolean;
          logo_size_percent: number;
          receipt_heading: string | null;
          receipt_prefix: string;
          receipt_footer: string | null;
          validity_label: string;
          thank_you_message: string | null;
          gst_enabled: boolean;
          gstin: string | null;
          gst_legal_name: string | null;
          prices_include_gst: boolean;
          paper_width_mm: number;
          member_id_prefix: string;
          member_id_separator: string;
          member_id_digits: number;
          member_id_start_number: number;
          member_id_year_mode: MemberIdYearMode;
          pt_enabled: boolean;
          pt_rate_per_session: string;
          updated_at: Date;
          logo_public_url: string | null;
          header_public_url: string | null;
          receipt_public_url: string | null;
        }[]
      >`
        SELECT
          s."id",
          s."business_name",
          s."address",
          s."city",
          s."state",
          s."pin_code",
          s."phone",
          s."email",
          s."header_text",
          s."logo_sha256",
          s."logo_asset_id",
          s."header_image_asset_id",
          s."receipt_asset_id",
          s."show_logo",
          s."logo_size_percent",
          s."receipt_heading",
          s."receipt_prefix",
          s."receipt_footer",
          s."validity_label",
          s."thank_you_message",
          s."gst_enabled",
          s."gstin",
          s."gst_legal_name",
          s."prices_include_gst",
          s."paper_width_mm",
          s."member_id_prefix",
          s."member_id_separator",
          s."member_id_digits",
          s."member_id_start_number",
          s."member_id_year_mode",
          s."pt_enabled",
          s."pt_rate_per_session"::text AS "pt_rate_per_session",
          s."updated_at",
          la."public_url" AS "logo_public_url",
          ha."public_url" AS "header_public_url",
          ra."public_url" AS "receipt_public_url"
        FROM ${GYM_SETTINGS_TABLE} AS s
        LEFT JOIN ${MEDIA_ASSETS_TABLE} AS la ON la."id" = s."logo_asset_id"
        LEFT JOIN ${MEDIA_ASSETS_TABLE} AS ha ON ha."id" = s."header_image_asset_id"
        LEFT JOIN ${MEDIA_ASSETS_TABLE} AS ra ON ra."id" = s."receipt_asset_id"
        WHERE s."id" = 1
        LIMIT 1`,
    );
    if (DEV_PERF_LOGS) {
      const dbMs = performance.now() - startedAt;
      if (dbMs >= 250) {
        const pool = this.prisma.poolStats();
        const reqPrefix = requestId ? `[${requestId}] ` : '';
        this.log.debug(
          `${reqPrefix}GET /settings db=${dbMs.toFixed(1)}ms pool=${pool.totalCount}/${pool.idleCount}/${pool.waitingCount}`,
        );
      }
    }
    if (!row) {
      throw new NotFoundException('Gym settings have not been configured yet');
    }
    return {
      id: row.id,
      businessName: row.business_name,
      address: row.address,
      city: row.city,
      state: row.state,
      pinCode: row.pin_code,
      phone: row.phone,
      email: row.email,
      headerText: row.header_text,
      logoSha256: row.logo_sha256,
      logoAssetId: row.logo_asset_id,
      headerImageAssetId: row.header_image_asset_id,
      receiptAssetId: row.receipt_asset_id,
      showLogo: row.show_logo,
      logoSizePercent: row.logo_size_percent,
      receiptHeading: row.receipt_heading,
      receiptPrefix: row.receipt_prefix,
      receiptFooter: row.receipt_footer,
      validityLabel: row.validity_label,
      thankYouMessage: row.thank_you_message,
      gstEnabled: row.gst_enabled,
      gstin: row.gstin,
      gstLegalName: row.gst_legal_name,
      pricesIncludeGst: row.prices_include_gst,
      paperWidthMm: row.paper_width_mm,
      memberIdPrefix: row.member_id_prefix,
      memberIdSeparator: row.member_id_separator,
      memberIdDigits: row.member_id_digits,
      memberIdStartNumber: row.member_id_start_number,
      memberIdYearMode: row.member_id_year_mode,
      ptEnabled: row.pt_enabled,
      ptRatePerSession: new Decimal(row.pt_rate_per_session),
      updatedAt: row.updated_at,
      logoUrl:
        row.logo_asset_id
          ? row.logo_public_url || `/assets/${row.logo_asset_id}`
          : row.logo_sha256
            ? `/logos/${row.logo_sha256}`
            : null,
      headerImageUrl: row.header_image_asset_id
        ? row.header_public_url || `/assets/${row.header_image_asset_id}`
        : null,
      receiptAssetUrl: row.receipt_asset_id
        ? row.receipt_public_url || `/assets/${row.receipt_asset_id}`
        : null,
      storageMode: this.storage.usesObjectStorage ? 's3' : 'postgres',
    };
  }

  /** Business details printed on receipts. 404 until configured. */
  @Get()
  @Roles('ADMIN', 'STAFF')
  get(@Req() req?: AuthenticatedRequest & RequestWithId) {
    return this.getWithAssets(req?.requestId);
  }

  /** Creates or replaces the business details. Affects only receipts issued afterwards. */
  @Put()
  @Roles('ADMIN')
  async put(
    @Body() dto: GymSettingsDto,
    @Req() req?: AuthenticatedRequest & RequestWithId,
  ) {
    const totalStart = performance.now();
    if (dto.gstEnabled && (!dto.gstin || !dto.gstLegalName)) {
      throw new BadRequestException(
        'GST mode needs the verified GSTIN and legal name',
      );
    }
    let gstCheckMs = 0;
    if (dto.gstEnabled) {
      const gstStart = performance.now();
      // Every item must be ready to print on a tax invoice (docs/GST.md).
      const missing = await this.prisma.catalogueItem.findMany({
        where: { active: true, sacCode: null },
        select: { name: true },
      });
      gstCheckMs = performance.now() - gstStart;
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
      ...(dto.logoSizePercent !== undefined
        ? { logoSizePercent: dto.logoSizePercent }
        : {}),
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
    const actor: AuthenticatedAdmin | undefined = req?.admin;
    const txStart = performance.now();
    const updated = await this.prisma.$transaction(
      async (tx) => {
        const saved = await tx.gymSettings.upsert({
          where: { id: 1 },
          create: { id: 1, ...data },
          update: data,
        });
        if (actor) {
          await this.audit.record(
            {
              actor,
              action: 'SETTINGS_UPDATED',
              targetType: 'settings',
              targetId: '1',
              summary: 'Updated gym business settings',
              metadata: {
                receiptPrefix: data.receiptPrefix,
                gstEnabled: data.gstEnabled,
                pricesIncludeGst: data.pricesIncludeGst,
                showLogo: data.showLogo,
                ...(dto.logoSizePercent !== undefined
                  ? { logoSizePercent: dto.logoSizePercent }
                  : {}),
                ...(dto.paperWidthMm !== undefined
                  ? { paperWidthMm: dto.paperWidthMm }
                  : {}),
              },
            },
            tx,
          );
        }
        return saved;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
    const txMs = performance.now() - txStart;
    const assetsStart = performance.now();
    const formatted = await this.formatSettingsWithAssets(updated);
    if (DEV_PERF_LOGS) {
      const assetsMs = performance.now() - assetsStart;
      const totalMs = performance.now() - totalStart;
      if (totalMs >= 250) {
        const pool = this.prisma.poolStats();
        const reqPrefix = req?.requestId ? `[${req.requestId}] ` : '';
        this.log.debug(
          `${reqPrefix}PUT /settings gstCheck=${gstCheckMs.toFixed(1)}ms tx=${txMs.toFixed(1)}ms assets=${assetsMs.toFixed(1)}ms total=${totalMs.toFixed(1)}ms pool=${pool.totalCount}/${pool.idleCount}/${pool.waitingCount}`,
        );
      }
    }
    return formatted;
  }

  /** Updates default receipt thermal paper width (80 / 100 / 120 mm) for future receipts. */
  @Put('paper')
  @Roles('ADMIN')
  async putPaper(
    @Body() dto: PaperSettingsDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    try {
      const actor = req?.admin;
      await this.prisma.$transaction(
        async (tx) => {
          await tx.gymSettings.update({
            where: { id: 1 },
            data: { paperWidthMm: dto.paperWidthMm },
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'PAPER_SETTINGS_UPDATED',
                targetType: 'settings',
                targetId: '1',
                summary: `Updated receipt paper width to ${dto.paperWidthMm} mm`,
                metadata: { paperWidthMm: dto.paperWidthMm },
              },
              tx,
            );
          }
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
      return this.getWithAssets();
    } catch (e) {
      if (isPrismaError(e, 'P2025')) {
        throw new NotFoundException('Gym settings have not been configured yet');
      }
      throw e;
    }
  }

  /** Current independent Personal Training status and authoritative per-session rate. */
  @Get('personal-training')
  @Roles('ADMIN', 'STAFF')
  async getPersonalTraining() {
    const s = await this.prisma.withRetry(() =>
      this.prisma.gymSettings.findUnique({
        where: { id: 1 },
        select: { ptEnabled: true, ptRatePerSession: true },
      }),
    );
    if (!s) {
      throw new NotFoundException('Gym settings have not been configured yet');
    }
    return {
      ptEnabled: s.ptEnabled,
      ptRatePerSession: s.ptRatePerSession,
    };
  }

  /** Enables/disables independent Personal Training and sets the per-session rate (ADMIN only). */
  @Put('personal-training')
  @Roles('ADMIN')
  async putPersonalTraining(
    @Body() dto: PersonalTrainingSettingsDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    const actor = req?.admin;
    const updated = await this.prisma.$transaction(
      async (tx) => {
        const existing = await tx.gymSettings.findUnique({
          where: { id: 1 },
          select: { id: true, ptEnabled: true, ptRatePerSession: true },
        });
        if (!existing) {
          throw new NotFoundException(
            'Gym settings have not been configured yet',
          );
        }
        const nextRate =
          dto.ptRatePerSession !== undefined
            ? dto.ptRatePerSession
            : existing.ptRatePerSession.toString();
        if (dto.ptRatePerSession !== undefined && Number(dto.ptRatePerSession) <= 0) {
          throw new BadRequestException(
            'Price per session must be greater than 0',
          );
        }
        if (dto.ptEnabled && Number(nextRate) <= 0) {
          throw new BadRequestException(
            'Enter a price per session before enabling Personal Training',
          );
        }
        const saved = await tx.gymSettings.update({
          where: { id: 1 },
          data: {
            ptEnabled: dto.ptEnabled,
            ptRatePerSession: nextRate,
          },
          select: { ptEnabled: true, ptRatePerSession: true },
        });
        if (actor) {
          await this.audit.record(
            {
              actor,
              action: 'PT_SETTINGS_UPDATED',
              targetType: 'settings',
              targetId: '1',
              summary: `Updated Personal Training (${saved.ptEnabled ? 'active' : 'disabled'}, ₹${saved.ptRatePerSession.toString()}/session)`,
              metadata: {
                previousEnabled: existing.ptEnabled,
                ptEnabled: saved.ptEnabled,
                previousRate: existing.ptRatePerSession.toString(),
                ptRatePerSession: saved.ptRatePerSession.toString(),
              },
            },
            tx,
          );
        }
        return saved;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
    return {
      ptEnabled: updated.ptEnabled,
      ptRatePerSession: updated.ptRatePerSession,
    };
  }

  /** Updates Member ID generation format for future members (existing Member IDs stay untouched). */
  @Put('member-id')
  @Roles('ADMIN')
  async putMemberIdConfig(
    @Body() dto: MemberIdConfigDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    try {
      const actor = req?.admin;
      const prefix = dto.memberIdPrefix.trim().toUpperCase();
      await this.prisma.$transaction(
        async (tx) => {
          await tx.gymSettings.update({
            where: { id: 1 },
            data: {
              memberIdPrefix: prefix,
              memberIdSeparator: dto.memberIdSeparator,
              memberIdDigits: dto.memberIdDigits,
              memberIdStartNumber: dto.memberIdStartNumber,
              memberIdYearMode: dto.memberIdYearMode,
            },
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'MEMBER_ID_SETTINGS_UPDATED',
                targetType: 'settings',
                targetId: '1',
                summary: `Updated Member ID format (${prefix})`,
                metadata: {
                  memberIdPrefix: prefix,
                  memberIdSeparator: dto.memberIdSeparator,
                  memberIdDigits: dto.memberIdDigits,
                  memberIdStartNumber: dto.memberIdStartNumber,
                  memberIdYearMode: dto.memberIdYearMode,
                },
              },
              tx,
            );
          }
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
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
  async putLogo(@Body() body: Buffer, @Req() req?: AuthenticatedRequest) {
    const validated = await this.storage.validateImage(body, {
      maxBytes: 204_800,
      allowedTypes: ['image/png', 'image/jpeg'],
      oversizedAsPayloadTooLarge: true,
      stripMetadata: true,
    });
    try {
      assertDrawableImage(validated.buffer);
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
    const actor = req?.admin;
    await this.prisma.$transaction(
      async (tx) => {
        // Logos are immutable and shared by hash, so an identical upload is a no-op insert.
        await tx.logo.createMany({
          data: [
            {
              sha256: validated.sha256,
              contentType: validated.contentType,
              data: new Uint8Array(validated.buffer),
            },
          ],
          skipDuplicates: true,
        });
        await tx.gymSettings.update({
          where: { id: 1 },
          data: { logoSha256: validated.sha256, logoAssetId: null },
        });
        if (actor) {
          await this.audit.record(
            {
              actor,
              action: 'LOGO_UPDATED',
              targetType: 'settings',
              targetId: '1',
              summary: 'Updated receipt logo',
              metadata: {
                contentType: validated.contentType,
                sizeBytes: validated.sizeBytes,
                sha256: validated.sha256,
              },
            },
            tx,
          );
        }
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
    return this.getWithAssets();
  }

  /** Stops printing a logo on new receipts. Receipts already issued keep theirs. */
  @Delete('logo')
  @Roles('ADMIN')
  async deleteLogo(@Req() req?: AuthenticatedRequest) {
    try {
      const actor = req?.admin;
      await this.prisma.$transaction(
        async (tx) => {
          await tx.gymSettings.update({
            where: { id: 1 },
            data: { logoSha256: null, logoAssetId: null },
          });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'LOGO_REMOVED',
                targetType: 'settings',
                targetId: '1',
                summary: 'Removed receipt logo from new receipts',
              },
              tx,
            );
          }
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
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

@ApiTags('settings')
@Controller('admin/assets')
@Roles('ADMIN')
export class AdminAssetsController {
  private readonly log = new Logger('Assets');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  /** Upload PNG, JPG, JPEG, or WebP for LOGO, HEADER_IMAGE, or RECEIPT_ASSET. */
  @Post()
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @ApiConsumes('image/png', 'image/jpeg', 'image/webp')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  async upload(
    @Query() query: AssetKindQuery,
    @Body() body: Buffer,
    @Req() req?: AuthenticatedRequest & RequestWithId,
  ) {
    const totalStart = performance.now();
    const validateStart = performance.now();
    const validated = await this.storage.validateImage(body, {
      stripMetadata: true,
    });
    const validateMs = performance.now() - validateStart;
    if (this.storage.usesObjectStorage) {
      const settings = await this.prisma.gymSettings.findUnique({
        where: { id: 1 },
        select: { id: true },
      });
      if (!settings) {
        throw new ConflictException('Save business details before uploading');
      }
    }
    const stored = await this.storage.putObject(
      query.kind,
      validated.sha256,
      validated.contentType,
      validated.buffer,
    );
    const dbStart = performance.now();
    const actor = req?.admin;
    let asset: {
      id: string;
      kind: AssetKind;
      contentType: string;
      sizeBytes: number;
      storageProvider: string;
      publicUrl: string | null;
    };
    try {
      asset = await this.prisma.$transaction(
        async (tx) => {
          const created = await tx.mediaAsset.create({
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
              ? { logoAssetId: created.id, logoSha256: null }
              : query.kind === AssetKind.HEADER_IMAGE
                ? { headerImageAssetId: created.id }
                : { receiptAssetId: created.id };
          await tx.gymSettings.update({ where: { id: 1 }, data: patch });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'ASSET_UPLOADED',
                targetType: 'media_asset',
                targetId: created.id,
                summary: `Uploaded ${query.kind.replaceAll('_', ' ').toLowerCase()} asset`,
                metadata: {
                  kind: query.kind,
                  contentType: created.contentType,
                  sizeBytes: created.sizeBytes,
                  storageProvider: created.storageProvider,
                },
              },
              tx,
            );
          }
          return created;
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (e) {
      if (stored.storageProvider === 's3') {
        await this.storage.deleteObject(stored.storageKey).catch(() => {
          this.log.warn('Failed to clean up orphaned object after DB error');
        });
      }
      if (isPrismaError(e, 'P2025')) {
        throw new ConflictException('Save business details before uploading');
      }
      throw e;
    }
    if (DEV_PERF_LOGS) {
      const dbMs = performance.now() - dbStart;
      const totalMs = performance.now() - totalStart;
      if (totalMs >= 250) {
        const pool = this.prisma.poolStats();
        const reqPrefix = req?.requestId ? `[${req.requestId}] ` : '';
        this.log.debug(
          `${reqPrefix}POST /admin/assets bytes=${validated.sizeBytes} validate=${validateMs.toFixed(1)}ms db=${dbMs.toFixed(1)}ms total=${totalMs.toFixed(1)}ms pool=${pool.totalCount}/${pool.idleCount}/${pool.waitingCount}`,
        );
      }
    }
    return {
      ...asset,
      url: asset.publicUrl || `/assets/${asset.id}`,
    };
  }

  /** Unlinks an asset slot from new receipts while keeping historical asset records intact. */
  @Delete(':kind')
  async remove(
    @Param('kind') kindRaw: string,
    @Req() req?: AuthenticatedRequest,
  ) {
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
      const actor = req?.admin;
      await this.prisma.$transaction(
        async (tx) => {
          await tx.gymSettings.update({ where: { id: 1 }, data: patch });
          if (actor) {
            await this.audit.record(
              {
                actor,
                action: 'ASSET_REMOVED',
                targetType: 'settings',
                targetId: '1',
                summary: `Removed ${kind.replaceAll('_', ' ').toLowerCase()} asset from new receipts`,
                metadata: { kind },
              },
              tx,
            );
          }
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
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
