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
  Put,
  StreamableFile,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateBy,
} from 'class-validator';
import { isPrismaError, PrismaService } from '../database/prisma.service.js';
import { assertDrawableImage } from '../receipts/receipt-pdf.js';
import { ReceiptText } from '../receipts/receipt-fonts.js';

export const PHONE_PATTERN = /^\+?[0-9]{10,13}$/;
/** The business phone as printed, e.g. "(+91) 96457 84580". */
const DISPLAY_PHONE = /^(?=(?:\D*\d){10,13}\D*$)[0-9+() -]{10,20}$/;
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
  @IsOptional()
  @Matches(DISPLAY_PHONE, {
    message: 'phone must be 10-13 digits, optionally with + ( ) spaces or -',
  })
  phone?: string;
  /** 1-4 characters keeps "PREF/26-27/00001" within GST's 16-character invoice number limit. */
  @Matches(/^[A-Z0-9]{1,4}$/, {
    message: 'receiptPrefix must be 1-4 uppercase letters or digits',
  })
  receiptPrefix: string;
  /** Printed centred; line breaks are kept. */
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) receiptFooter?: string;
  /** Leave false until the GST registration has been verified (see docs/GST.md). */
  @IsBoolean() gstEnabled: boolean;
  @IsOptional() @IsGstin() gstin?: string;
  @IsOptional() @IsString() @Length(1, 120) @ReceiptText() gstLegalName?: string;
  /** Whether catalogue prices already include GST (only used when gstEnabled). */
  @IsBoolean() pricesIncludeGst: boolean;
}

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(private readonly prisma: PrismaService) {}

  /** Business details printed on receipts. 404 until configured. */
  @Get()
  async get() {
    const settings = await this.prisma.gymSettings.findUnique({
      where: { id: 1 },
    });
    if (!settings)
      throw new NotFoundException('Gym settings have not been configured yet');
    return settings;
  }

  /** Creates or replaces the business details. Affects only receipts issued afterwards. */
  @Put()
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
      receiptPrefix: dto.receiptPrefix,
      gstEnabled: dto.gstEnabled,
      pricesIncludeGst: dto.pricesIncludeGst,
      phone: dto.phone ?? null,
      receiptFooter: dto.receiptFooter ?? null,
      gstin: dto.gstin ?? null,
      gstLegalName: dto.gstLegalName ?? null,
    };
    // The logo is managed by its own endpoints and kept as it is.
    return this.prisma.gymSettings.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
  }

  /** Sets the logo printed on receipts issued from now on. Body: the PNG or JPEG file itself. */
  @Put('logo')
  // Logos are kept forever (receipts point at them), so uploads are rationed.
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @ApiConsumes('image/png', 'image/jpeg')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  async putLogo(@Body() body: Buffer) {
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
    return this.prisma.gymSettings.update({
      where: { id: 1 },
      data: { logoSha256: sha256 },
    });
  }

  /** Stops printing a logo on new receipts. Receipts already issued keep theirs. */
  @Delete('logo')
  async deleteLogo() {
    try {
      return await this.prisma.gymSettings.update({
        where: { id: 1 },
        data: { logoSha256: null },
      });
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
      ? await this.prisma.logo.findUnique({ where: { sha256 } })
      : null;
    if (!logo) throw new NotFoundException('Logo not found');
    return new StreamableFile(Buffer.from(logo.data), {
      type: logo.contentType,
    });
  }
}

@Module({ controllers: [SettingsController, LogosController] })
export class SettingsModule {}
