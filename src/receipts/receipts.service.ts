import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import type { GymSettings } from '../generated/prisma/client.js';
import {
  DB_SCHEMA,
  isPrismaError,
  PrismaService,
} from '../database/prisma.service.js';
import { Decimal, stableHash } from '../common/money.js';
import { calculateReceipt } from './calculator.js';
import { SheetsSyncService } from '../sheets/sheets.js';
import { StorageService } from '../storage/storage.service.js';
import {
  financialYear,
  formatReceiptNumber,
  istDayStart,
} from './numbering.js';
import {
  CARD_LAST_FOUR_PATTERN,
  CreateReceiptDto,
  DraftReceiptPdfDto,
  ListReceiptsQuery,
  QuoteReceiptDto,
  ReceiptLineDto,
  UPI_ID_PATTERN,
} from './receipts.dto.js';

type Db = PrismaService | Prisma.TransactionClient;

const DETAIL = {
  include: {
    items: { orderBy: { lineNo: 'asc' } },
    reissuedFrom: { select: { id: true, receiptNumber: true } },
    reissuedAs: { select: { id: true, receiptNumber: true } },
    sheetSync: { select: { status: true, lastError: true, syncedAt: true } },
  },
  omit: { idempotencyKey: true, requestHash: true },
} satisfies Prisma.ReceiptDefaultArgs;

export type ReceiptDetail = Prisma.ReceiptGetPayload<typeof DETAIL>;

/** Business details as printed on a receipt, frozen at issue time. */
export interface Issuer {
  businessName: string;
  address: string;
  city?: string | null;
  state?: string | null;
  pinCode?: string | null;
  phone: string | null;
  email?: string | null;
  headerText?: string | null;
  receiptHeading?: string | null;
  validityLabel?: string | null;
  thankYouMessage?: string | null;
  showLogo?: boolean;
  /** Key of the logo in the logos table (rows there never change). */
  logoSha256: string | null;
  logoAssetId?: string | null;
  logoUrl?: string | null;
  headerImageAssetId?: string | null;
  headerImageUrl?: string | null;
  receiptAssetId?: string | null;
  receiptAssetUrl?: string | null;
  gstin: string | null;
  gstLegalName: string | null;
  receiptFooter: string | null;
}

type SettingsWithAssets = GymSettings & {
  logoAsset?: { id: string; publicUrl: string | null } | null;
  headerImageAsset?: { id: string; publicUrl: string | null } | null;
  receiptAsset?: { id: string; publicUrl: string | null } | null;
};

const assetRef = (
  asset: { id: string; publicUrl: string | null } | null | undefined,
) => (asset ? asset.publicUrl || `/assets/${asset.id}` : null);

/** The issuer block a receipt issued now would carry. GST identity only in GST mode. */
const toIssuer = (settings: SettingsWithAssets): Issuer => ({
  businessName: settings.businessName,
  address: settings.address,
  city: settings.city,
  state: settings.state,
  pinCode: settings.pinCode,
  phone: settings.phone,
  email: settings.email,
  headerText: settings.headerText,
  receiptHeading: settings.receiptHeading,
  validityLabel: settings.validityLabel,
  thankYouMessage: settings.thankYouMessage,
  showLogo: settings.showLogo,
  logoSha256: settings.logoSha256,
  logoAssetId: settings.logoAssetId,
  logoUrl:
    assetRef(settings.logoAsset) ??
    (settings.logoSha256 ? `/logos/${settings.logoSha256}` : null),
  headerImageAssetId: settings.headerImageAssetId,
  headerImageUrl: assetRef(settings.headerImageAsset),
  receiptAssetId: settings.receiptAssetId,
  receiptAssetUrl: assetRef(settings.receiptAsset),
  gstin: settings.gstEnabled ? settings.gstin : null,
  gstLegalName: settings.gstEnabled ? settings.gstLegalName : null,
  receiptFooter: settings.receiptFooter,
});

const COUNTERS = Prisma.raw(`"${DB_SCHEMA}"."receipt_counters"`);

/**
 * Catalogue items with dummy prices, for trying the app before the real price list exists.
 * While any of them is active, no receipt can be issued (backend README, "Items and prices").
 */
const TEMPORARY_ITEM_PREFIX = 'TEST - ';

/** Queues a receipt for the Google Sheets history again (after a void). */
const requeueSheet = (receiptId: string) => ({
  where: { receiptId },
  create: { receiptId },
  update: {
    status: 'PENDING' as const,
    revision: { increment: 1 },
    attempts: 0,
    nextAttemptAt: new Date(),
    lastError: null,
    syncedAt: null,
  },
});

@Injectable()
export class ReceiptsService {
  private readonly log = new Logger('Receipts');

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: SheetsSyncService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Server-side totals for the editor and the save confirmation: everything the receipt
   * would contain except its number and time. Nothing is saved.
   *
   * `quoteHash` fingerprints all of it. Saving must send the hash of the quote the user
   * confirmed; if prices or settings changed in between, saving is refused (409) with the
   * new quote, so a receipt never silently differs from what was confirmed.
   */
  async quote(dto: QuoteReceiptDto) {
    return (await this.buildQuote(this.prisma, dto)).quote;
  }

  private async buildQuote(db: Db, dto: QuoteReceiptDto) {
    const settings = await this.requireSettings(db);
    const lines = await this.loadLines(db, dto.items);
    const calc = this.calculate(lines, dto.discount, settings);
    const received = dto.amountReceived
      ? new Decimal(dto.amountReceived)
      : calc.total;
    const quote = {
      ...calc,
      lines: calc.lines.map((l, i) => ({
        catalogueItemId: lines[i].item.id,
        name: lines[i].item.name,
        sacCode: lines[i].item.sacCode,
        unitPrice: lines[i].item.price,
        quantity: lines[i].quantity,
        ...l,
      })),
      gstApplied: settings.gstEnabled,
      pricesIncludeGst: settings.pricesIncludeGst,
      issuer: toIssuer(settings),
      amountReceived: received,
      changeDue: Decimal.max(received.sub(calc.total), 0),
    };
    return {
      quote: { ...quote, quoteHash: stableHash(quote) },
      settings,
      lines,
      calc,
    };
  }

  /**
   * Builds a non-persisted receipt object from current form values so the client can download
   * or share an 80 mm PDF before saving, without consuming an official receipt number.
   */
  async draftPdfData(dto: DraftReceiptPdfDto): Promise<{
    receipt: ReceiptDetail;
    images: { logo?: Buffer; headerImage?: Buffer; receiptAsset?: Buffer };
  }> {
    const { settings, lines, calc } = await this.buildQuote(this.prisma, dto);
    const payment = this.payment(dto, calc.total);
    const reissuedFrom = dto.reissuedFromId
      ? await this.prisma.receipt.findUnique({
          where: { id: dto.reissuedFromId },
          select: { id: true, receiptNumber: true },
        })
      : null;
    if (dto.reissuedFromId && !reissuedFrom) {
      throw new NotFoundException('Original receipt not found');
    }
    const issuer = toIssuer(settings);
    const issuedAt = new Date();
    const receipt = {
      id: 'draft',
      receiptNumber: 'DRAFT',
      financialYear: '',
      status: 'ISSUED',
      issuedAt,
      memberName: dto.memberName?.trim() || '-',
      memberCode: dto.memberCode?.trim() || null,
      memberPhone: dto.memberPhone ?? null,
      membershipType: dto.membershipType?.trim() || null,
      membershipStart: null,
      membershipEnd: dto.membershipEnd ? new Date(dto.membershipEnd) : null,
      subtotal: calc.subtotal,
      discount: calc.discount,
      taxableAmount: calc.taxableAmount,
      cgstAmount: calc.cgstAmount,
      sgstAmount: calc.sgstAmount,
      total: calc.total,
      paymentMethod: dto.paymentMethod,
      ...payment,
      gstApplied: settings.gstEnabled,
      pricesIncludeGst: settings.pricesIncludeGst,
      issuer: issuer as unknown as Prisma.JsonValue,
      notes: dto.notes?.trim() || null,
      voidedAt: null,
      voidReason: null,
      reissuedFromId: reissuedFrom?.id ?? null,
      reissuedFrom,
      reissuedAs: null,
      sheetSync: null,
      items: lines.map(({ item, quantity }, i) => ({
        id: `draft-${i}`,
        receiptId: 'draft',
        lineNo: i + 1,
        catalogueItemId: item.id,
        name: item.name,
        sacCode: item.sacCode,
        unitPrice: item.price,
        quantity,
        ...calc.lines[i],
      })),
    } satisfies ReceiptDetail;
    return {
      receipt,
      images: await this.receiptImages(receipt),
    };
  }

  /**
   * Issues a receipt exactly once per idempotency key. With `reissue`, the original is
   * voided and the new receipt linked to it in the same transaction.
   */
  async issue(
    dto: CreateReceiptDto,
    idempotencyKey: string,
    client: string,
    reissue?: { originalId: string; reason: string },
  ): Promise<ReceiptDetail> {
    const requestHash = stableHash({ operation: reissue ?? 'create', dto });
    const previous = await this.findReplay(idempotencyKey, requestHash);
    if (previous) return previous;
    if (
      dto.membershipStart &&
      dto.membershipEnd &&
      dto.membershipEnd < dto.membershipStart
    ) {
      throw new BadRequestException(
        'membershipEnd must not be before membershipStart',
      );
    }
    try {
      const receipt = await this.prisma.$transaction(
        async (tx) => {
          await this.refuseWhileTemporaryItems(tx);
          const { quote, settings, lines, calc } = await this.buildQuote(
            tx,
            dto,
          );
          if (quote.quoteHash !== dto.quoteHash) {
            throw new ConflictException({
              statusCode: 409,
              message:
                'Prices or settings changed after you checked this receipt. Review the new total and confirm again.',
              quote,
            });
          }
          const payment = this.payment(dto, calc.total);

          if (reissue) await this.voidForReissue(tx, reissue);

          // Taken last, so the counter row stays locked for as short a time as possible.
          // A rollback also rolls the counter back: numbering stays gapless.
          const issuedAt = new Date();
          const fy = financialYear(issuedAt);
          const [{ last_number }] = await tx.$queryRaw<
            { last_number: number }[]
          >`
            INSERT INTO ${COUNTERS} AS c (prefix, financial_year, last_number)
            VALUES (${settings.receiptPrefix}, ${fy}, 1)
            ON CONFLICT (prefix, financial_year) DO UPDATE SET last_number = c.last_number + 1
            RETURNING last_number`;

          return tx.receipt.create({
            data: {
              receiptNumber: formatReceiptNumber(
                settings.receiptPrefix,
                fy,
                last_number,
              ),
              financialYear: fy,
              issuedAt,
              memberName: dto.memberName,
              memberCode: dto.memberCode,
              memberPhone: dto.memberPhone,
              membershipType: dto.membershipType,
              membershipStart: dto.membershipStart
                ? new Date(dto.membershipStart)
                : null,
              membershipEnd: dto.membershipEnd
                ? new Date(dto.membershipEnd)
                : null,
              subtotal: calc.subtotal,
              discount: calc.discount,
              taxableAmount: calc.taxableAmount,
              cgstAmount: calc.cgstAmount,
              sgstAmount: calc.sgstAmount,
              total: calc.total,
              paymentMethod: dto.paymentMethod,
              ...payment,
              gstApplied: settings.gstEnabled,
              pricesIncludeGst: settings.pricesIncludeGst,
              issuer: { ...toIssuer(settings) },
              notes: dto.notes,
              idempotencyKey,
              requestHash,
              reissuedFromId: reissue?.originalId,
              sheetSync: { create: {} },
              items: {
                create: lines.map(({ item, quantity }, i) => ({
                  lineNo: i + 1,
                  catalogueItemId: item.id,
                  name: item.name,
                  sacCode: item.sacCode,
                  unitPrice: item.price,
                  quantity,
                  ...calc.lines[i],
                })),
              },
            },
            ...DETAIL,
          });
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      this.log.log(
        reissue
          ? `Receipt ${receipt.receiptNumber} reissued for ${reissue.originalId} (client ${client})`
          : `Receipt ${receipt.receiptNumber} issued (client ${client})`,
      );
      this.sheets.kick();
      return receipt;
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        // The same key committed in a concurrent request: answer with that receipt.
        const concurrent = await this.findReplay(idempotencyKey, requestHash);
        if (concurrent) return concurrent;
        if (reissue)
          throw new ConflictException('This receipt has already been reissued');
      }
      throw e;
    }
  }

  async void(
    id: string,
    reason: string,
    client: string,
  ): Promise<ReceiptDetail> {
    const count = await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.receipt.updateMany({
          where: { id, status: 'ISSUED' },
          data: {
            status: 'VOID',
            voidedAt: new Date(),
            voidReason: reason,
          },
        });
        if (count) await tx.sheetSync.upsert(requeueSheet(id));
        return count;
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
    if (count === 0) {
      await this.get(id); // 404 if missing
      throw new ConflictException('Receipt is already void');
    }
    this.log.log(`Receipt ${id} voided (client ${client})`);
    this.sheets.kick();
    return this.get(id);
  }

  async get(id: string) {
    const receipt = await this.prisma.receipt.findUnique({
      where: { id },
      ...DETAIL,
    });
    if (!receipt) throw new NotFoundException('Receipt not found');
    return {
      ...receipt,
      sheetStatus: this.sheets.receiptState(receipt.sheetSync?.status),
    };
  }

  /** The logo the receipt was issued with, for its PDF. */
  async logo(receipt: ReceiptDetail): Promise<Buffer | undefined> {
    const issuer = receipt.issuer as unknown as Issuer;
    if (issuer.showLogo === false) return undefined;
    if (issuer.logoAssetId) {
      return this.loadAssetPdfBuffer(issuer.logoAssetId);
    }
    const sha256 = issuer.logoSha256;
    if (!sha256) return undefined;
    const logo = await this.prisma.logo.findUnique({ where: { sha256 } });
    return logo ? Buffer.from(logo.data) : undefined;
  }

  async receiptImages(receipt: ReceiptDetail): Promise<{
    logo?: Buffer;
    headerImage?: Buffer;
    receiptAsset?: Buffer;
  }> {
    const issuer = receipt.issuer as unknown as Issuer;
    const [logo, headerImage, receiptAsset] = await Promise.all([
      this.logo(receipt),
      issuer.headerImageAssetId
        ? this.loadAssetPdfBuffer(issuer.headerImageAssetId)
        : Promise.resolve(undefined),
      issuer.receiptAssetId
        ? this.loadAssetPdfBuffer(issuer.receiptAssetId)
        : Promise.resolve(undefined),
    ]);
    return { logo, headerImage, receiptAsset };
  }

  private async loadAssetPdfBuffer(id: string): Promise<Buffer | undefined> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id } });
    if (!asset) return undefined;
    const raw =
      asset.storageProvider === 's3'
        ? await this.storage.getObject(asset.storageKey)
        : asset.data
          ? Buffer.from(asset.data)
          : undefined;
    if (!raw) return undefined;
    return this.storage.toPdfDrawable(raw, asset.contentType);
  }

  async list(query: ListReceiptsQuery) {
    const q = query.q?.trim();
    const where: Prisma.ReceiptWhereInput = {
      status: query.status,
      ...(query.sheetStatus
        ? { sheetSync: { is: { status: query.sheetStatus } } }
        : {}),
      issuedAt: {
        gte: query.from ? istDayStart(query.from) : undefined,
        lt: query.to
          ? new Date(istDayStart(query.to).getTime() + 86_400_000)
          : undefined,
      },
      ...(q && {
        OR: [
          { receiptNumber: { contains: q, mode: 'insensitive' } },
          { memberName: { contains: q, mode: 'insensitive' } },
          { memberCode: { equals: q, mode: 'insensitive' } },
          { memberPhone: { contains: q } },
        ],
      }),
    };
    const skip = (query.page - 1) * query.pageSize;
    // Run sequentially outside a transaction so read pagination never triggers
    // Prisma's 2s $transaction start timeout (P2028) or pg concurrent-client warnings.
    const { total, data } = await this.prisma.withRetry(async () => {
      const total = await this.prisma.receipt.count({ where });
      const data =
        skip >= total
          ? []
          : await this.prisma.receipt.findMany({
              where,
              orderBy: { issuedAt: 'desc' },
              skip,
              take: query.pageSize,
              select: {
                id: true,
                receiptNumber: true,
                status: true,
                issuedAt: true,
                memberName: true,
                memberCode: true,
                memberPhone: true,
                membershipType: true,
                subtotal: true,
                discount: true,
                total: true,
                paymentMethod: true,
                reissuedFrom: { select: { id: true, receiptNumber: true } },
                reissuedAs: { select: { id: true, receiptNumber: true } },
                sheetSync: { select: { status: true } },
              },
            });
      return { total, data };
    });
    return {
      data: data.map(({ sheetSync, ...r }) => ({
        ...r,
        sheetStatus: this.sheets.receiptState(sheetSync?.status),
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  private async findReplay(idempotencyKey: string, requestHash: string) {
    const existing = await this.prisma.receipt.findUnique({
      where: { idempotencyKey },
      include: DETAIL.include,
    });
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key has already been used for a different request',
      );
    }
    const { idempotencyKey: _k, requestHash: _h, ...receipt } = existing;
    return receipt;
  }

  /** No real receipt while the catalogue still has active items with dummy prices. */
  private async refuseWhileTemporaryItems(db: Db) {
    const temporary = await db.catalogueItem.count({
      where: { active: true, name: { startsWith: TEMPORARY_ITEM_PREFIX } },
    });
    if (temporary) {
      throw new ConflictException(
        `Receipts cannot be saved yet: the catalogue still has ${temporary} active temporary test item${temporary === 1 ? '' : 's'} ` +
          `(names starting "${TEMPORARY_ITEM_PREFIX}") with dummy prices. Add the real BAR N BOX items and prices, ` +
          'then deactivate the temporary items.',
      );
    }
  }

  private async requireSettings(db: Db): Promise<SettingsWithAssets> {
    const settings = await db.gymSettings.findUnique({
      where: { id: 1 },
      include: {
        logoAsset: { select: { id: true, publicUrl: true } },
        headerImageAsset: { select: { id: true, publicUrl: true } },
        receiptAsset: { select: { id: true, publicUrl: true } },
      },
    });
    if (!settings) {
      throw new ConflictException(
        'Configure the gym settings before issuing receipts',
      );
    }
    return settings;
  }

  private async loadLines(db: Db, lines: ReceiptLineDto[]) {
    const ids = lines.map((l) => l.catalogueItemId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(
        'List each catalogue item once and use quantity instead',
      );
    }
    const found = await db.catalogueItem.findMany({
      where: { id: { in: ids } },
    });
    const byId = new Map(found.map((item) => [item.id, item]));
    return lines.map((line) => {
      const item = byId.get(line.catalogueItemId);
      if (!item?.active) {
        throw new BadRequestException(
          `Catalogue item ${line.catalogueItemId} is not available`,
        );
      }
      return { item, quantity: line.quantity };
    });
  }

  private calculate(
    lines: Awaited<ReturnType<ReceiptsService['loadLines']>>,
    discount: string | undefined,
    settings: { gstEnabled: boolean; pricesIncludeGst: boolean },
  ) {
    try {
      return calculateReceipt(
        lines.map(({ item, quantity }) => ({
          unitPrice: item.price,
          quantity,
          gstRate: item.gstRate,
        })),
        new Decimal(discount ?? 0),
        settings,
      );
    } catch (e) {
      if (e instanceof RangeError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  private payment(
    dto: Pick<
      CreateReceiptDto,
      | 'paymentMethod'
      | 'amountReceived'
      | 'cardType'
      | 'cardLastFour'
      | 'upiId'
      | 'showPaymentDetails'
    >,
    total: Decimal,
  ) {
    const amountReceived = dto.amountReceived
      ? new Decimal(dto.amountReceived)
      : total;
    if (amountReceived.lt(total)) {
      throw new BadRequestException('Amount received is less than the total');
    }
    if (dto.paymentMethod !== 'CASH' && !amountReceived.eq(total)) {
      throw new BadRequestException('Only cash payments can include change');
    }

    const showPaymentDetails = dto.showPaymentDetails ?? true;
    const upiId = dto.upiId?.trim() || undefined;

    if (dto.paymentMethod === 'CASH') {
      if (dto.cardType || dto.cardLastFour || upiId) {
        throw new BadRequestException(
          'Card or UPI details are not allowed for cash payments',
        );
      }
      return {
        amountReceived,
        changeDue: amountReceived.sub(total),
        cardType: null,
        cardLastFour: null,
        upiId: null,
        showPaymentDetails,
      };
    }

    if (dto.paymentMethod === 'CARD') {
      if (upiId) {
        throw new BadRequestException(
          'UPI ID is not allowed for card payments',
        );
      }
      if (
        !dto.cardType ||
        !dto.cardLastFour ||
        !CARD_LAST_FOUR_PATTERN.test(dto.cardLastFour)
      ) {
        throw new BadRequestException(
          'Card type and last 4 digits are required for card payments',
        );
      }
      return {
        amountReceived,
        changeDue: new Decimal(0),
        cardType: dto.cardType,
        cardLastFour: dto.cardLastFour,
        upiId: null,
        showPaymentDetails,
      };
    }

    if (dto.paymentMethod === 'UPI') {
      if (dto.cardType || dto.cardLastFour) {
        throw new BadRequestException(
          'Card details are not allowed for UPI payments',
        );
      }
      if (!upiId || !UPI_ID_PATTERN.test(upiId)) {
        throw new BadRequestException(
          'Valid UPI ID is required for UPI payments',
        );
      }
      return {
        amountReceived,
        changeDue: new Decimal(0),
        cardType: null,
        cardLastFour: null,
        upiId,
        showPaymentDetails,
      };
    }

    throw new BadRequestException('Payment method must be Cash, Card, or UPI');
  }

  private async voidForReissue(
    tx: Prisma.TransactionClient,
    { originalId, reason }: { originalId: string; reason: string },
  ) {
    const original = await tx.receipt.findUnique({
      where: { id: originalId },
      select: { id: true },
    });
    if (!original) throw new NotFoundException('Receipt to reissue not found');
    // Already void (voided earlier, or by a concurrent reissue) is fine: the unique
    // reissued_from_id then decides whether a replacement already exists.
    const { count } = await tx.receipt.updateMany({
      where: { id: originalId, status: 'ISSUED' },
      data: {
        status: 'VOID',
        voidedAt: new Date(),
        voidReason: `Reissued: ${reason}`.slice(0, 300),
      },
    });
    if (count) await tx.sheetSync.upsert(requeueSheet(originalId));
  }
}
