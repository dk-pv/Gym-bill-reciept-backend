import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.module.js';
import { Prisma } from '../generated/prisma/client.js';
import type { GymSettings } from '../generated/prisma/client.js';
import type { AuthenticatedAdmin } from '../auth/auth.guard.js';
import {
  DB_SCHEMA,
  isPrismaError,
  PrismaService,
} from '../database/prisma.service.js';
import { Decimal, stableHash } from '../common/money.js';
import { normalizeInternationalPhone } from '../common/phone.js';
import { calculateReceipt } from './calculator.js';
import { StorageService } from '../storage/storage.service.js';
import {
  buildSequentialSchedule,
  formatYmdDisplay,
  isValidYmdDate,
  parseYmdUtc,
  periodsOverlap,
  resolveScheduleAnchor,
  syncAllMemberMemberships,
  syncMemberMembershipState,
  ymdOf,
} from '../members/membership-schedule.js';
import {
  computePtValidUntil,
  financialYear,
  formatReceiptNumber,
  istDate,
  istDayStart,
} from './numbering.js';
import {
  CARD_LAST_FOUR_PATTERN,
  CreateReceiptDto,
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
  logoSizePercent?: number | null;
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
  logoSizePercent: settings.logoSizePercent ?? 100,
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
const RECEIPTS = Prisma.raw(`"${DB_SCHEMA}"."receipts"`);
const MEMBERS = Prisma.raw(`"${DB_SCHEMA}"."members"`);
const ADMINS = Prisma.raw(`"${DB_SCHEMA}"."admins"`);
const RECEIPT_STATUS_TYPE = Prisma.raw(`"${DB_SCHEMA}"."ReceiptStatus"`);
const ADMIN_ROLE_TYPE = Prisma.raw(`"${DB_SCHEMA}"."AdminRole"`);
const MEMBER_STATUS_TYPE = Prisma.raw(`"${DB_SCHEMA}"."MemberStatus"`);
const IST_CLOCK = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

/**
 * Catalogue items with dummy prices, for trying the app before the real price list exists.
 * While any of them is active, no receipt can be issued (backend README, "Items and prices").
 */
const TEMPORARY_ITEM_PREFIX = 'TEST - ';

const MAX_PDF_IMAGE_CACHE_ENTRIES = 16;
const MAX_PDF_IMAGE_CACHE_BYTES = 8 * 1024 * 1024;

@Injectable()
export class ReceiptsService {
  private readonly log = new Logger('Receipts');
  /** Bounded LRU cache of immutable logo / media_asset PDF-ready buffers (never stores receipts or billing data). */
  private readonly pdfImageCache = new Map<string, Buffer>();
  private pdfImageCacheBytes = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  private getCachedPdfImage(key: string): Buffer | undefined {
    const hit = this.pdfImageCache.get(key);
    if (!hit) return undefined;
    // Refresh recency (LRU).
    this.pdfImageCache.delete(key);
    this.pdfImageCache.set(key, hit);
    return hit;
  }

  private setCachedPdfImage(key: string, buf: Buffer): void {
    if (buf.byteLength === 0 || buf.byteLength > MAX_PDF_IMAGE_CACHE_BYTES) return;
    const prev = this.pdfImageCache.get(key);
    if (prev) {
      this.pdfImageCacheBytes -= prev.byteLength;
      this.pdfImageCache.delete(key);
    }
    while (
      this.pdfImageCache.size >= MAX_PDF_IMAGE_CACHE_ENTRIES ||
      this.pdfImageCacheBytes + buf.byteLength > MAX_PDF_IMAGE_CACHE_BYTES
    ) {
      const oldestKey = this.pdfImageCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.pdfImageCache.get(oldestKey)!;
      this.pdfImageCacheBytes -= oldest.byteLength;
      this.pdfImageCache.delete(oldestKey);
    }
    this.pdfImageCache.set(key, buf);
    this.pdfImageCacheBytes += buf.byteLength;
  }

  /**
   * Server-side totals for the editor and the save confirmation: everything the receipt
   * would contain except its number and time. Nothing is saved.
   *
   * `quoteHash` fingerprints all of it. Saving must send the hash of the quote the user
   * confirmed; if prices or settings changed in between, saving is refused (409) with the
   * new quote, so a receipt never silently differs from what was confirmed.
   */
  async quote(dto: QuoteReceiptDto, actor?: AuthenticatedAdmin) {
    return this.prisma.withRetry(
      async () => (await this.buildQuote(this.prisma, dto, actor)).quote,
    );
  }

  private async buildQuote(
    db: Db,
    dto: QuoteReceiptDto,
    actor?: AuthenticatedAdmin,
    todayYmd = istDate(new Date()),
  ) {
    const settings = await this.requireSettings(db);
    const lines = await this.loadLines(
      db,
      dto.items,
      settings,
      actor,
      todayYmd,
    );
    const calc = this.calculate(lines, dto.discount, settings);
    const received = dto.amountReceived
      ? new Decimal(dto.amountReceived)
      : calc.total;
    const quote = {
      ...calc,
      lines: calc.lines.map((l, i) => ({
        ...(lines[i].itemType ? { itemType: lines[i].itemType } : {}),
        catalogueItemId: lines[i].item.id,
        name: lines[i].item.name,
        sacCode: lines[i].item.sacCode,
        unitPrice: lines[i].unitPrice,
        quantity: lines[i].quantity,
        ptSections: lines[i].ptSections,
        ptDurationMonths: lines[i].ptDurationMonths,
        ptRatePerSection: lines[i].ptRatePerSection,
        ptStartDate: lines[i].ptStartDate,
        ptEndDate: lines[i].ptEndDate,
        ptStaffId: lines[i].ptStaffId,
        ptStaffName: lines[i].ptStaffName,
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
   * Issues a receipt exactly once per idempotency key. With `reissue`, the original is
   * voided and the new receipt linked to it in the same transaction.
   */
  async issue(
    dto: CreateReceiptDto,
    idempotencyKey: string,
    client: string,
    reissue?: { originalId: string; reason: string },
    admin?: AuthenticatedAdmin,
  ): Promise<ReceiptDetail> {
    const requestHash = stableHash({ operation: reissue ?? 'create', dto });
    const previous = await this.findReplay(idempotencyKey, requestHash, admin);
    if (previous) return previous;
    if (!dto.items?.length) {
      throw new BadRequestException(
        'Please add at least one plan or product to the receipt.',
      );
    }
    if (dto.membershipStart !== undefined && dto.membershipStart !== null) {
      if (!isValidYmdDate(dto.membershipStart)) {
        throw new BadRequestException(
          'Membership Start Date is not a valid calendar date.',
        );
      }
    }
    if (
      dto.expectedMembershipStart !== undefined &&
      dto.expectedMembershipStart !== null &&
      !isValidYmdDate(dto.expectedMembershipStart)
    ) {
      throw new BadRequestException(
        'expectedMembershipStart is not a valid calendar date.',
      );
    }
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
          const issuedAt = new Date();
          const todayYmd = istDate(issuedAt);
          const { quote, settings, lines, calc } = await this.buildQuote(
            tx,
            dto,
            admin,
            todayYmd,
          );
          if (quote.quoteHash !== dto.quoteHash) {
            throw new ConflictException({
              statusCode: 409,
              message:
                'Prices or settings changed after you checked this receipt. Review the new total and confirm again.',
              quote,
            });
          }
          if (calc.total.lte(0)) {
            throw new BadRequestException(
              'Please add at least one plan or product to the receipt.',
            );
          }
          const payment = this.payment(dto, calc.total);

          const isPtOnly =
            lines.length > 0 && lines.every((l) => l.isPersonalTrainingLine);
          if (!dto.memberId?.trim() && !isPtOnly) {
            throw new BadRequestException(
              'Please select a member before creating a receipt.',
            );
          }

          let linkedMember: {
            id: string;
            status: string;
            name: string;
          } | null = null;
          if (dto.memberId?.trim()) {
            linkedMember = await tx.member.findUnique({
              where: { id: dto.memberId },
              select: { id: true, status: true, name: true },
            });
            if (!linkedMember) {
              throw new BadRequestException('Selected member was not found');
            }
            if (linkedMember.status === 'ARCHIVED') {
              throw new BadRequestException(
                'Archived members cannot receive receipts until restored',
              );
            }
          }
          let linkedPlan: {
            id: string;
            name: string;
            planCode: string;
            pricingType: string;
            catalogueItemId: string;
            archivedAt: Date | null;
          } | null = null;
          if (dto.membershipPlanId) {
            linkedPlan = await tx.membershipPlan.findUnique({
              where: { id: dto.membershipPlanId },
              select: {
                id: true,
                name: true,
                planCode: true,
                pricingType: true,
                catalogueItemId: true,
                archivedAt: true,
              },
            });
            if (!linkedPlan || linkedPlan.archivedAt) {
              throw new BadRequestException(
                'Selected membership plan is not available',
              );
            }
            if (
              !lines.some((line) => line.item.id === linkedPlan!.catalogueItemId)
            ) {
              throw new BadRequestException(
                'Selected membership plan must be included as a receipt line item.',
              );
            }
          }

          // Determine all affected members up front so row locks are always acquired
          // in sorted UUID order before touching receipts (deadlock-free with hardDelete).
          let originalMemberId: string | null = null;
          if (reissue) {
            const origRef = await tx.receipt.findUnique({
              where: { id: reissue.originalId },
              select: { memberId: true },
            });
            if (!origRef) {
              throw new NotFoundException('Receipt to reissue not found');
            }
            originalMemberId = origRef.memberId;
          }
          const memberIdsToLock = [
            ...new Set(
              [linkedMember?.id, originalMemberId].filter(
                (id): id is string => Boolean(id),
              ),
            ),
          ].sort();
          for (const memberId of memberIdsToLock) {
            await tx.$queryRaw`SELECT "id" FROM ${MEMBERS} WHERE "id" = ${memberId}::uuid FOR UPDATE`;
          }

          if (
            dto.membershipStart !== undefined &&
            dto.membershipStart !== null &&
            dto.membershipStart > todayYmd
          ) {
            throw new BadRequestException(
              'Membership Start Date cannot be in the future.',
            );
          }

          if (reissue) {
            const originalReceipt = await this.voidForReissue(
              tx,
              reissue,
              admin,
            );
            const periodsToCancel = await tx.membershipHistory.findMany({
              where: {
                receiptId: reissue.originalId,
                status: { in: ['ACTIVE', 'UPCOMING', 'EXPIRED'] },
              },
              select: {
                id: true,
                memberId: true,
                membershipPlanId: true,
                startDate: true,
                expiryDate: true,
              },
            });
            if (periodsToCancel.length > 0) {
              await tx.membershipHistory.updateMany({
                where: {
                  id: { in: periodsToCancel.map((p) => p.id) },
                },
                data: { status: 'CANCELLED' },
              });
              // Clear any member snapshot still pointing at a period cancelled by this reissue
              // so subsequent scheduling (or a product-only reissue) cannot keep a phantom expiry.
              const cancelledByMember = new Map<
                string,
                typeof periodsToCancel
              >();
              for (const p of periodsToCancel) {
                const list = cancelledByMember.get(p.memberId) ?? [];
                list.push(p);
                cancelledByMember.set(p.memberId, list);
              }
              for (const [mId, cancelledRows] of cancelledByMember.entries()) {
                const mSnap = await tx.member.findUnique({
                  where: { id: mId },
                  select: {
                    id: true,
                    status: true,
                    membershipPlanId: true,
                    membershipStartDate: true,
                    membershipExpiryDate: true,
                  },
                });
                if (!mSnap) continue;
                const matchedCancelled = cancelledRows.some(
                  (c) =>
                    mSnap.membershipPlanId === c.membershipPlanId &&
                    ymdOf(mSnap.membershipStartDate) === ymdOf(c.startDate) &&
                    ymdOf(mSnap.membershipExpiryDate) === ymdOf(c.expiryDate),
                );
                if (matchedCancelled) {
                  await tx.member.update({
                    where: { id: mId },
                    data: {
                      membershipPlanId: null,
                      membershipPlanName: null,
                      membershipStartDate: null,
                      membershipExpiryDate: null,
                      ...(mSnap.status === 'EXPIRED' ? { status: 'ACTIVE' } : {}),
                    },
                  });
                }
              }
            }
            if (
              originalReceipt.memberId &&
              originalReceipt.memberId !== linkedMember?.id
            ) {
              await syncMemberMembershipState(
                tx,
                originalReceipt.memberId,
                todayYmd,
              );
            }
          }

          if (linkedMember) {
            await syncMemberMembershipState(tx, linkedMember.id, todayYmd);
          }

          // Build sequential membership units ONLY from FIXED plans explicitly purchased on this receipt.
          // Personal Training duration is informational only and never enters the queue.
          const fixedUnits: Array<{
            durationValue: number;
            durationUnit: 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS';
            plan: {
              id: string;
              name: string;
              planCode: string;
              pricingType: string;
              durationValue: number;
              durationUnit: 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS';
            };
            priceCharged: Decimal;
          }> = [];
          let hasVariablePlan = false;
          for (let idx = 0; idx < lines.length; idx++) {
            const line = lines[idx];
            if (line.isPersonalTrainingLine) {
              hasVariablePlan = true;
              continue;
            }
            const plan = line.item.membershipPlan;
            if (!plan) continue;
            if (plan.pricingType === 'FIXED') {
              const lineTotal = calc.lines[idx].lineTotal;
              const qty = line.quantity;
              const perUnit = lineTotal
                .div(qty)
                .toDecimalPlaces(2, Decimal.ROUND_DOWN);
              const remainder = lineTotal.sub(perUnit.mul(qty));
              for (let q = 0; q < qty; q++) {
                fixedUnits.push({
                  durationValue: plan.durationValue,
                  durationUnit: plan.durationUnit,
                  plan,
                  priceCharged: q === qty - 1 ? perUnit.add(remainder) : perUnit,
                });
              }
            } else if (plan.pricingType === 'VARIABLE') {
              hasVariablePlan = true;
            }
          }

          let scheduledPeriods: ReturnType<
            typeof buildSequentialSchedule<(typeof fixedUnits)[number]>
          > = [];
          if (fixedUnits.length > 0 && linkedMember) {
            // Sequential within tx so one pg.Client never executes overlapping queries.
            const memberDates = await tx.member.findUnique({
              where: { id: linkedMember.id },
              select: { membershipExpiryDate: true },
            });
            const existingPeriods = await tx.membershipHistory.findMany({
              where: {
                memberId: linkedMember.id,
                status: { not: 'CANCELLED' },
                startDate: { not: null },
                expiryDate: { not: null },
              },
              select: { status: true, startDate: true, expiryDate: true },
            });
            const queuedPeriods = existingPeriods.filter(
              (p) => p.status === 'ACTIVE' || p.status === 'UPCOMING',
            );
            const sequentialAnchorYmd = resolveScheduleAnchor(todayYmd, [
              ymdOf(memberDates?.membershipExpiryDate),
              ...queuedPeriods.map((p) => ymdOf(p.expiryDate)),
            ]);
            // Preserve sequential scheduling: never allow a chosen start date to
            // override or overlap an existing ACTIVE or UPCOMING membership.
            const anchorYmd =
              sequentialAnchorYmd > todayYmd
                ? sequentialAnchorYmd
                : (dto.membershipStart ?? todayYmd);
            scheduledPeriods = buildSequentialSchedule(
              anchorYmd,
              fixedUnits,
              todayYmd,
            );
            if (
              dto.expectedMembershipStart !== undefined &&
              dto.expectedMembershipStart !== null &&
              dto.expectedMembershipStart !== anchorYmd
            ) {
              const scheduledEnd =
                scheduledPeriods[scheduledPeriods.length - 1].expiryYmd;
              throw new ConflictException({
                statusCode: 409,
                code: 'MEMBERSHIP_SCHEDULE_CHANGED',
                message: `Membership schedule changed. This plan will start on ${formatYmdDisplay(anchorYmd)} (ending ${formatYmdDisplay(scheduledEnd)}) instead of ${formatYmdDisplay(dto.expectedMembershipStart)}. Please review and confirm again.`,
                scheduledStart: anchorYmd,
                scheduledEnd,
                quote,
              });
            }
            for (const sp of scheduledPeriods) {
              for (const existing of existingPeriods) {
                const exStart = ymdOf(existing.startDate);
                const exExpiry = ymdOf(existing.expiryDate);
                if (
                  exStart &&
                  exExpiry &&
                  periodsOverlap(sp.startYmd, sp.expiryYmd, exStart, exExpiry)
                ) {
                  throw new ConflictException(
                    `Selected Membership Start Date overlaps an existing membership period (${formatYmdDisplay(exStart)} – ${formatYmdDisplay(exExpiry)}).`,
                  );
                }
              }
            }
          }

          // Never trust client-provided membershipEnd; product-only, custom-only,
          // and PT-only receipts never record membership dates or create history.
          const effectivePlan = isPtOnly
            ? null
            : (linkedPlan ?? scheduledPeriods[0]?.plan.plan ?? null);
          const membershipStart =
            !isPtOnly && scheduledPeriods.length > 0
              ? parseYmdUtc(scheduledPeriods[0].startYmd)
              : null;
          const membershipEnd =
            !isPtOnly && scheduledPeriods.length > 0
              ? parseYmdUtc(scheduledPeriods[scheduledPeriods.length - 1].expiryYmd)
              : null;
          const hasMembership = Boolean(!isPtOnly && scheduledPeriods.length > 0);
          const membershipType = isPtOnly
            ? dto.membershipType?.trim() || 'Personal Training'
            : hasMembership || hasVariablePlan
              ? dto.membershipType
              : undefined;

          const fy = financialYear(issuedAt);
          const [{ last_number }] = await tx.$queryRaw<
            { last_number: number }[]
          >`
            INSERT INTO ${COUNTERS} AS c (prefix, financial_year, last_number)
            VALUES (${settings.receiptPrefix}, ${fy}, 1)
            ON CONFLICT (prefix, financial_year) DO UPDATE SET last_number = c.last_number + 1
            RETURNING last_number`;

          const created = await tx.receipt.create({
            data: {
              receiptNumber: formatReceiptNumber(
                settings.receiptPrefix,
                fy,
                last_number,
              ),
              financialYear: fy,
              issuedAt,
              memberId: linkedMember?.id ?? null,
              membershipPlanId: effectivePlan?.id ?? null,
              paperWidthMm: settings.paperWidthMm ?? 100,
              memberName: linkedMember
                ? dto.memberName?.trim() || linkedMember.name
                : 'Walk-in Customer',
              memberCode: linkedMember ? dto.memberCode : null,
              memberPhone: dto.memberPhone
                ? normalizeInternationalPhone(dto.memberPhone)
                : dto.memberPhone ?? null,
              membershipType,
              membershipStart,
              membershipEnd,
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
              createdByAdminId: admin?.id ?? null,
              createdByUsername: null,
              createdByName: admin?.fullName?.trim() || admin?.email || null,
              createdByRole: admin?.role ?? null,
              items: {
                create: lines.map(
                  (
                    {
                      item,
                      quantity,
                      unitPrice,
                      ptSections,
                      ptDurationMonths,
                      ptRatePerSection,
                      ptStartDate,
                      ptEndDate,
                      ptStaffId,
                      ptStaffName,
                    },
                    i,
                  ) => ({
                    lineNo: i + 1,
                    catalogueItemId: item.id,
                    name: item.name,
                    sacCode: item.sacCode,
                    unitPrice,
                    quantity,
                    ptSections,
                    ptDurationMonths,
                    ptRatePerSection,
                    ptStartDate: ptStartDate ? parseYmdUtc(ptStartDate) : null,
                    ptEndDate: ptEndDate ? parseYmdUtc(ptEndDate) : null,
                    ptStaffId,
                    ptStaffName,
                    ...calc.lines[i],
                  }),
                ),
              },
            },
            ...DETAIL,
          });

          if (linkedMember && scheduledPeriods.length > 0) {
            const totalCount = scheduledPeriods.length;
            const baseNote =
              dto.notes?.trim() || `Receipt ${created.receiptNumber}`;
            for (let i = 0; i < totalCount; i++) {
              const sp = scheduledPeriods[i];
              await tx.membershipHistory.create({
                data: {
                  memberId: linkedMember.id,
                  membershipPlanId: sp.plan.plan.id,
                  planName: sp.plan.plan.name,
                  planCode: sp.plan.plan.planCode,
                  priceCharged: sp.plan.priceCharged,
                  eventType: reissue ? 'RECEIPT_REISSUED' : 'RECEIPT',
                  status: sp.status,
                  startDate: parseYmdUtc(sp.startYmd),
                  expiryDate: parseYmdUtc(sp.expiryYmd),
                  receiptId: created.id,
                  notes:
                    totalCount > 1
                      ? `${baseNote} (${i + 1}/${totalCount})`.slice(0, 300)
                      : baseNote.slice(0, 300),
                },
              });
            }
            await syncMemberMembershipState(tx, linkedMember.id, todayYmd);
          }

          if (admin) {
            await this.audit.record(
              {
                actor: admin,
                action: reissue ? 'RECEIPT_REISSUED' : 'RECEIPT_CREATED',
                targetType: 'receipt',
                targetId: created.id,
                summary: reissue
                  ? `Reissued receipt ${created.receiptNumber}`
                  : `Created receipt ${created.receiptNumber} (${calc.total.toString()})`,
              },
              tx,
            );
          }

          return created;
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      this.log.log(
        reissue
          ? `Receipt ${receipt.receiptNumber} reissued for ${reissue.originalId} (client ${client})`
          : `Receipt ${receipt.receiptNumber} issued (client ${client})`,
      );
      return receipt;
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        // The same key committed in a concurrent request: answer with that receipt.
        const concurrent = await this.findReplay(
          idempotencyKey,
          requestHash,
          admin,
        );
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
    actor?: AuthenticatedAdmin,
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
        if (count > 0 && actor) {
          await this.audit.record(
            {
              actor,
              action: 'RECEIPT_VOIDED',
              targetType: 'receipt',
              targetId: id,
              summary: `Voided receipt (${reason.slice(0, 120)})`,
            },
            tx,
          );
        }
        return count;
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
    if (count === 0) {
      await this.get(id); // 404 if missing
      throw new ConflictException('Receipt is already void');
    }
    this.log.log(`Receipt ${id} voided (client ${client})`);
    return this.get(id);
  }

  /**
   * Permanently deletes a receipt, its line items, and any legacy sheet_sync row in one
   * atomic transaction. Members and membership history rows are preserved (unlinked),
   * replacement receipts in reissue chains are preserved (unlinked), receipt_counters are
   * never decremented so receipt numbers are never reused, and a minimal RECEIPT_DELETED
   * audit record is written in the same transaction without copying receipt line items.
   */
  async hardDelete(
    id: string,
    rawReason: string,
    client: string,
    actor: AuthenticatedAdmin,
  ): Promise<{ deleted: true; id: string; receiptNumber: string }> {
    if (actor.role !== 'ADMIN') {
      throw new ForbiddenException(
        'Only admins can permanently delete receipts.',
      );
    }
    const reason = rawReason.trim();
    if (!reason) {
      throw new BadRequestException('Deletion reason is required');
    }
    const deletedAt = new Date();
    const deletedAtIst = `${istDate(deletedAt)} ${IST_CLOCK.format(deletedAt).toUpperCase()} IST`;

    const result = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('gym_billing.allow_receipt_delete', 'on', true)`;
        const [existing] = await tx.$queryRaw<
          { id: string; receipt_number: string; total: string }[]
        >`
          SELECT "id", "receipt_number", "total"::text AS "total"
          FROM ${RECEIPTS}
          WHERE "id" = ${id}::uuid
          FOR UPDATE`;
        if (!existing) {
          throw new NotFoundException('Receipt not found');
        }

        // Preserve members and membership history while detaching the deleted receipt link.
        await tx.membershipHistory.updateMany({
          where: { receiptId: id },
          data: { receiptId: null },
        });
        // Preserve any replacement receipt that referenced this receipt as its reissue source.
        await tx.receipt.updateMany({
          where: { reissuedFromId: id },
          data: { reissuedFromId: null },
        });
        // Remove any dependent legacy Sheets outbox row for this receipt.
        await tx.sheetSync.deleteMany({ where: { receiptId: id } });
        // Remove all line items, then the receipt record itself.
        await tx.receiptItem.deleteMany({ where: { receiptId: id } });
        const removed = await tx.receipt.deleteMany({ where: { id } });
        if (removed.count !== 1) {
          throw new NotFoundException('Receipt not found');
        }

        // Audit only minimal deletion facts (never retain receipt contents or line items).
        const amount = new Decimal(existing.total).toString();
        await this.audit.record(
          {
            actor,
            action: 'RECEIPT_DELETED',
            targetType: 'receipt',
            targetId: existing.id,
            summary: `Deleted ${existing.receipt_number} (₹${amount}) — ${reason}`,
            metadata: {
              receiptNumber: existing.receipt_number,
              amount,
              reason,
              deletedAtIst,
            },
          },
          tx,
        );

        return {
          deleted: true as const,
          id: existing.id,
          receiptNumber: existing.receipt_number,
        };
      },
      { maxWait: 10_000, timeout: 20_000 },
    );

    this.log.log(
      `Receipt ${result.receiptNumber} (${result.id}) permanently deleted (client ${client})`,
    );
    return result;
  }

  async getForUser(id: string, user: AuthenticatedAdmin) {
    const receipt = await this.get(id);
    if (user.role === 'STAFF' && receipt.createdByAdminId !== user.id) {
      throw new ForbiddenException('You can only access receipts you created.');
    }
    return receipt;
  }

  async get(id: string) {
    const receipt = await this.prisma.withRetry(() =>
      this.prisma.receipt.findUnique({
        where: { id },
        ...DETAIL,
      }),
    );
    if (!receipt) throw new NotFoundException('Receipt not found');
    return receipt;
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
    const cacheKey = `logo:${sha256}`;
    const cached = this.getCachedPdfImage(cacheKey);
    if (cached) return cached;
    const logo = await this.prisma.withRetry(() =>
      this.prisma.logo.findUnique({ where: { sha256 } }),
    );
    if (!logo) return undefined;
    const buf = Buffer.from(logo.data);
    this.setCachedPdfImage(cacheKey, buf);
    return buf;
  }

  async receiptImages(receipt: ReceiptDetail): Promise<{
    logo?: Buffer;
    headerImage?: Buffer;
    receiptAsset?: Buffer;
  }> {
    const issuer = receipt.issuer as unknown as Issuer;
    // Sequential within one receipt download so one PDF never grabs multiple pool connections at once.
    const logo = await this.logo(receipt);
    const headerImage = issuer.headerImageAssetId
      ? await this.loadAssetPdfBuffer(issuer.headerImageAssetId)
      : undefined;
    const receiptAsset = issuer.receiptAssetId
      ? await this.loadAssetPdfBuffer(issuer.receiptAssetId)
      : undefined;
    return { logo, headerImage, receiptAsset };
  }

  private async loadAssetPdfBuffer(id: string): Promise<Buffer | undefined> {
    const cacheKey = `asset:${id}`;
    const cached = this.getCachedPdfImage(cacheKey);
    if (cached) return cached;
    const asset = await this.prisma.withRetry(() =>
      this.prisma.mediaAsset.findUnique({ where: { id } }),
    );
    if (!asset) return undefined;
    const raw =
      asset.storageProvider === 's3'
        ? await this.storage.getObject(asset.storageKey)
        : asset.data
          ? Buffer.from(asset.data)
          : undefined;
    if (!raw) return undefined;
    const drawable = await this.storage.toPdfDrawable(raw, asset.contentType);
    this.setCachedPdfImage(cacheKey, drawable);
    return drawable;
  }

  async list(query: ListReceiptsQuery, viewer?: AuthenticatedAdmin) {
    const q = query.q?.trim();
    const andClauses: Prisma.ReceiptWhereInput[] = [];
    if (q) {
      andClauses.push({
        OR: [
          { receiptNumber: { contains: q, mode: 'insensitive' } },
          { memberName: { contains: q, mode: 'insensitive' } },
          { memberCode: { contains: q, mode: 'insensitive' } },
          { memberPhone: { contains: q } },
        ],
      });
    }
    if (query.membershipPlanId) {
      andClauses.push({
        OR: [
          { membershipPlanId: query.membershipPlanId },
          {
            items: {
              some: {
                catalogueItem: {
                  membershipPlan: { id: query.membershipPlanId },
                },
              },
            },
          },
        ],
      });
    }
    const where: Prisma.ReceiptWhereInput = {
      ...(viewer?.role === 'STAFF' ? { createdByAdminId: viewer.id } : {}),
      status: query.status,
      paymentMethod: query.paymentMethod,
      issuedAt: {
        gte: query.from ? istDayStart(query.from) : undefined,
        lt: query.to
          ? new Date(istDayStart(query.to).getTime() + 86_400_000)
          : undefined,
      },
      ...(andClauses.length ? { AND: andClauses } : {}),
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
                createdByAdminId: true,
                createdByUsername: true,
                createdByName: true,
                createdByRole: true,
                reissuedFrom: { select: { id: true, receiptNumber: true } },
                reissuedAs: { select: { id: true, receiptNumber: true } },
              },
            });
      return { total, data };
    });
    return {
      data,
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  async dashboard(scopedUserId?: string) {
    const now = new Date();
    const today = istDate(now);
    const todayStart = istDayStart(today);
    const tomorrowStart = new Date(todayStart.getTime() + 86_400_000);
    const [curYear, curMonth] = today.split('-').map(Number);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const thisMonthStart = istDayStart(`${curYear}-${pad2(curMonth)}-01`);
    const nextMonthStart = istDayStart(
      curMonth === 12
        ? `${curYear + 1}-01-01`
        : `${curYear}-${pad2(curMonth + 1)}-01`,
    );

    return this.prisma.withRetry(async () => {
      if (scopedUserId) {
        const receiptScope = { createdByAdminId: scopedUserId };
        const [agg] = await this.prisma.$queryRaw<
          {
            today_count: number;
            today_sum: string;
            month_count: number;
            month_sum: string;
          }[]
        >`
          SELECT
            COUNT(*) FILTER (WHERE "issued_at" >= ${todayStart} AND "issued_at" < ${tomorrowStart})::int AS "today_count",
            COALESCE(SUM("total") FILTER (WHERE "issued_at" >= ${todayStart} AND "issued_at" < ${tomorrowStart}), 0)::text AS "today_sum",
            COUNT(*) FILTER (WHERE "issued_at" >= ${thisMonthStart} AND "issued_at" < ${nextMonthStart})::int AS "month_count",
            COALESCE(SUM("total") FILTER (WHERE "issued_at" >= ${thisMonthStart} AND "issued_at" < ${nextMonthStart}), 0)::text AS "month_sum"
          FROM ${RECEIPTS}
          WHERE "created_by_admin_id" = ${scopedUserId}::uuid
            AND "status" = 'ISSUED'::${RECEIPT_STATUS_TYPE}
            AND "issued_at" >= ${thisMonthStart < todayStart ? thisMonthStart : todayStart}
            AND "issued_at" < ${nextMonthStart > tomorrowStart ? nextMonthStart : tomorrowStart}`;
        const recentReceipts = await this.prisma.receipt.findMany({
          where: receiptScope,
          orderBy: { issuedAt: 'desc' },
          take: 20,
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
            createdByAdminId: true,
            createdByUsername: true,
            createdByName: true,
            createdByRole: true,
            reissuedFrom: { select: { id: true, receiptNumber: true } },
            reissuedAs: { select: { id: true, receiptNumber: true } },
          },
        });
        return {
          today: {
            receiptCount: Number(agg?.today_count ?? 0),
            totalAmount: new Decimal(agg?.today_sum ?? '0').toString(),
          },
          month: {
            receiptCount: Number(agg?.month_count ?? 0),
            totalAmount: new Decimal(agg?.month_sum ?? '0').toString(),
          },
          recentReceipts,
        };
      }

      await syncAllMemberMemberships(this.prisma, today);
      const todayDate = new Date(`${today}T00:00:00.000Z`);
      const soonYmd = new Date(todayDate.getTime() + 7 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      // Single round-trip scalar-subquery count keeps dashboard fast and avoids pool pressure.
      const [counts] = await this.prisma.$queryRaw<
        {
          total_receipts: number;
          active_staff: number;
          active_members: number;
          expiring_soon: number;
        }[]
      >`
        SELECT
          (SELECT COUNT(*)::int FROM ${RECEIPTS} WHERE "status" = 'ISSUED'::${RECEIPT_STATUS_TYPE}) AS "total_receipts",
          (SELECT COUNT(*)::int FROM ${ADMINS} WHERE "role" = 'STAFF'::${ADMIN_ROLE_TYPE} AND "active" = true) AS "active_staff",
          (SELECT COUNT(*)::int FROM ${MEMBERS}
            WHERE "status" = 'ACTIVE'::${MEMBER_STATUS_TYPE}
              AND ("membership_expiry_date" IS NULL OR "membership_expiry_date" >= ${today}::date)
          ) AS "active_members",
          (SELECT COUNT(*)::int FROM ${MEMBERS}
            WHERE "status" = 'ACTIVE'::${MEMBER_STATUS_TYPE}
              AND "membership_expiry_date" >= ${today}::date
              AND "membership_expiry_date" <= ${soonYmd}::date
          ) AS "expiring_soon"`;
      return {
        totalReceipts: Number(counts?.total_receipts ?? 0),
        activeStaff: Number(counts?.active_staff ?? 0),
        activeMembers: Number(counts?.active_members ?? 0),
        expiringSoon: Number(counts?.expiring_soon ?? 0),
      };
    });
  }

  private async findReplay(
    idempotencyKey: string,
    requestHash: string,
    actor?: AuthenticatedAdmin,
  ) {
    const existing = await this.prisma.receipt.findUnique({
      where: { idempotencyKey },
      include: DETAIL.include,
    });
    if (!existing) return null;
    if (actor?.role === 'STAFF' && existing.createdByAdminId !== actor.id) {
      throw new ForbiddenException('You can only access receipts you created.');
    }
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

  private async loadLines(
    db: Db,
    lines: ReceiptLineDto[],
    settings: Pick<SettingsWithAssets, 'ptEnabled' | 'ptRatePerSession'>,
    actor?: AuthenticatedAdmin,
    todayYmd = istDate(new Date()),
  ) {
    const catalogueIds = lines.flatMap((l) =>
      l.catalogueItemId ? [l.catalogueItemId] : [],
    );
    const uniqueCatalogueIds = [...new Set(catalogueIds)];
    const found = uniqueCatalogueIds.length
      ? await db.catalogueItem.findMany({
          where: { id: { in: uniqueCatalogueIds } },
          include: {
            membershipPlan: {
              select: {
                id: true,
                name: true,
                planCode: true,
                pricingType: true,
                durationValue: true,
                durationUnit: true,
                archivedAt: true,
              },
            },
          },
        })
      : [];
    const byId = new Map(found.map((item) => [item.id, item]));
    const ptStaffIds = [
      ...new Set(
        lines.flatMap((l) =>
          l.itemType === 'PERSONAL_TRAINING' && l.ptStaffId
            ? [l.ptStaffId]
            : [],
        ),
      ),
    ];
    const ptStaffRows = ptStaffIds.length
      ? await db.adminUser.findMany({
          where: { id: { in: ptStaffIds } },
          select: {
            id: true,
            fullName: true,
            role: true,
            active: true,
            ptEnabled: true,
            ptRatePerSession: true,
          },
        })
      : [];
    const ptStaffById = new Map(ptStaffRows.map((s) => [s.id, s]));
    const seenNonFixedPlanIds = new Set<string>();
    let seenIndependentPt = false;
    for (const line of lines) {
      if (line.itemType === 'PERSONAL_TRAINING') {
        if (seenIndependentPt) {
          throw new BadRequestException(
            'List Personal Training once per receipt.',
          );
        }
        seenIndependentPt = true;
        continue;
      }
      if (!line.catalogueItemId) continue;
      const item = byId.get(line.catalogueItemId);
      // Allow repeating FIXED membership plans as separate receipt line items for sequential scheduling.
      if (item?.membershipPlan?.pricingType === 'FIXED') continue;
      if (seenNonFixedPlanIds.has(line.catalogueItemId)) {
        throw new BadRequestException(
          'List each catalogue item once and use quantity instead',
        );
      }
      seenNonFixedPlanIds.add(line.catalogueItemId);
    }
    return lines.map((line) => {
      if (line.itemType === 'PERSONAL_TRAINING') {
        if (line.catalogueItemId !== undefined) {
          throw new BadRequestException(
            'Personal Training is independent and cannot reference a catalogue item.',
          );
        }
        if (line.customName !== undefined) {
          throw new BadRequestException(
            'Personal Training description cannot be overridden.',
          );
        }
        if (line.quantity !== 1) {
          throw new BadRequestException('Personal Training quantity must be 1.');
        }
        if (line.unitPrice !== undefined) {
          throw new BadRequestException(
            'Personal Training rate is set by Admin and cannot be modified.',
          );
        }
        if (!line.ptStaffId) {
          throw new BadRequestException('Please select a PT staff member.');
        }
        // PT-enabled STAFF accounts may only assign Personal Training receipts to themselves.
        if (
          actor?.role === 'STAFF' &&
          actor.ptEnabled &&
          line.ptStaffId !== actor.id
        ) {
          throw new ForbiddenException(
            'PT staff can only select their own account for Personal Training.',
          );
        }
        const ptStaff = ptStaffById.get(line.ptStaffId);
        if (!ptStaff || ptStaff.role !== 'STAFF') {
          throw new BadRequestException(
            'Selected PT staff member was not found.',
          );
        }
        if (!ptStaff.active) {
          throw new BadRequestException(
            'Selected PT staff member is inactive. Please select another PT staff member.',
          );
        }
        if (!ptStaff.ptEnabled) {
          throw new BadRequestException(
            'Selected staff member is not enabled for Personal Training.',
          );
        }
        const ratePerSession = new Decimal(ptStaff.ptRatePerSession);
        if (ratePerSession.lte(0)) {
          throw new BadRequestException(
            'Personal Training rate is not configured for the selected staff member.',
          );
        }
        const ptStaffName = ptStaff.fullName?.trim();
        if (!ptStaffName) {
          throw new BadRequestException(
            'Selected PT staff member is missing a display name.',
          );
        }
        if (line.ptSections === undefined) {
          throw new BadRequestException('Select number of sessions (1–100).');
        }
        if (line.ptDurationMonths === undefined) {
          throw new BadRequestException('Select duration (1–12 months).');
        }
        const ptStartYmd = line.ptStartDate ?? todayYmd;
        if (!isValidYmdDate(ptStartYmd)) {
          throw new BadRequestException(
            'PT Start Date is not a valid calendar date.',
          );
        }
        if (ptStartYmd > todayYmd) {
          throw new BadRequestException(
            'PT Start Date cannot be in the future.',
          );
        }
        const ptEndYmd = computePtValidUntil(
          ptStartYmd,
          line.ptDurationMonths,
        );
        const unitPrice = ratePerSession.mul(line.ptSections);
        return {
          itemType: 'PERSONAL_TRAINING' as const,
          isPersonalTrainingLine: true,
          item: {
            id: null as string | null,
            name: 'Personal Training',
            sacCode: '999723' as string | null,
            gstRate: new Decimal(0),
            membershipPlan: null as null | {
              id: string;
              name: string;
              planCode: string;
              pricingType: string;
              durationValue: number;
              durationUnit: 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS';
              archivedAt: Date | null;
            },
          },
          quantity: 1,
          unitPrice,
          ptSections: line.ptSections,
          ptDurationMonths: line.ptDurationMonths,
          ptRatePerSection: ratePerSession,
          ptStartDate: ptStartYmd as string | null,
          ptEndDate: ptEndYmd as string | null,
          ptStaffId: ptStaff.id as string | null,
          ptStaffName: ptStaffName as string | null,
        };
      }
      if (!line.catalogueItemId) {
        const customName = line.customName?.trim();
        if (!customName) {
          throw new BadRequestException('Enter an item description.');
        }
        if (
          line.ptStaffId !== undefined ||
          line.ptSections !== undefined ||
          line.ptDurationMonths !== undefined ||
          line.ptStartDate !== undefined
        ) {
          throw new BadRequestException(
            'PT start date, staff, sections, and duration are only valid for Personal Training.',
          );
        }
        if (line.unitPrice === undefined) {
          throw new BadRequestException('Enter a valid amount for the item.');
        }
        const unitPrice = new Decimal(line.unitPrice);
        if (unitPrice.lte(0)) {
          throw new BadRequestException('Item amount must be greater than 0.');
        }
        return {
          itemType: undefined as 'PERSONAL_TRAINING' | undefined,
          isPersonalTrainingLine: false,
          item: {
            id: null as string | null,
            name: customName,
            sacCode: null as string | null,
            gstRate: new Decimal(0),
            membershipPlan: null as null | {
              id: string;
              name: string;
              planCode: string;
              pricingType: string;
              durationValue: number;
              durationUnit: 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS';
              archivedAt: Date | null;
            },
          },
          quantity: line.quantity,
          unitPrice,
          ptSections: null as number | null,
          ptDurationMonths: null as number | null,
          ptRatePerSection: null as Decimal | null,
          ptStartDate: null as string | null,
          ptEndDate: null as string | null,
          ptStaffId: null as string | null,
          ptStaffName: null as string | null,
        };
      }
      if (line.customName !== undefined) {
        throw new BadRequestException(
          'Catalogue items cannot override their description.',
        );
      }
      const item = byId.get(line.catalogueItemId);
      if (!item?.active || item.membershipPlan?.archivedAt) {
        throw new BadRequestException(
          `Catalogue item ${line.catalogueItemId} is not available`,
        );
      }
      const isVariable = item.membershipPlan?.pricingType === 'VARIABLE';
      const isPersonalTraining = item.name
        .toLowerCase()
        .includes('personal training');
      if ((isVariable || isPersonalTraining) && line.quantity !== 1) {
        throw new BadRequestException(
          isPersonalTraining
            ? 'Personal Training quantity must be 1.'
            : `Quantity for "${item.name}" must be 1.`,
        );
      }
      if (isVariable) {
        if (line.unitPrice !== undefined) {
          throw new BadRequestException(
            isPersonalTraining
              ? 'Personal Training rate is set by Admin and cannot be modified.'
              : `Rate for "${item.name}" is set by Admin and cannot be modified.`,
          );
        }
        if (line.ptStaffId !== undefined) {
          throw new BadRequestException(
            'PT staff can only be selected for Personal Training.',
          );
        }
        if (!settings.ptEnabled) {
          throw new BadRequestException(
            'Personal Training is currently disabled.',
          );
        }
        const ratePerSection = new Decimal(settings.ptRatePerSession);
        if (ratePerSection.lte(0)) {
          throw new BadRequestException(
            isPersonalTraining
              ? 'Personal Training rate is not configured.'
              : `${item.name} rate is not configured.`,
          );
        }
        if (line.ptSections === undefined) {
          throw new BadRequestException('Select number of sessions (1–100).');
        }
        if (line.ptDurationMonths === undefined) {
          throw new BadRequestException('Select duration (1–12 months).');
        }
        const ptStartYmd = line.ptStartDate ?? todayYmd;
        if (!isValidYmdDate(ptStartYmd)) {
          throw new BadRequestException(
            'PT Start Date is not a valid calendar date.',
          );
        }
        if (ptStartYmd > todayYmd) {
          throw new BadRequestException(
            'PT Start Date cannot be in the future.',
          );
        }
        const ptEndYmd = computePtValidUntil(
          ptStartYmd,
          line.ptDurationMonths,
        );
        const unitPrice = ratePerSection.mul(line.ptSections);
        return {
          itemType: 'PERSONAL_TRAINING' as const,
          isPersonalTrainingLine: true,
          item,
          quantity: 1,
          unitPrice,
          ptSections: line.ptSections,
          ptDurationMonths: line.ptDurationMonths,
          ptRatePerSection: ratePerSection,
          ptStartDate: ptStartYmd as string | null,
          ptEndDate: ptEndYmd as string | null,
          ptStaffId: null as string | null,
          ptStaffName: null as string | null,
        };
      }
      if (
        line.ptStaffId !== undefined ||
        line.ptSections !== undefined ||
        line.ptDurationMonths !== undefined ||
        line.ptStartDate !== undefined
      ) {
        throw new BadRequestException(
          'PT start date, staff, sections, and duration are only valid for Personal Training.',
        );
      }
      if (
        line.unitPrice !== undefined &&
        !new Decimal(line.unitPrice).eq(item.price)
      ) {
        throw new BadRequestException(
          `Price for "${item.name}" is fixed by the catalogue`,
        );
      }
      return {
        itemType: undefined as 'PERSONAL_TRAINING' | undefined,
        isPersonalTrainingLine: false,
        item: {
          id: item.id as string | null,
          name: item.name,
          sacCode: item.sacCode,
          gstRate: item.gstRate,
          membershipPlan: item.membershipPlan,
        },
        quantity: line.quantity,
        unitPrice: new Decimal(item.price),
        ptSections: null as number | null,
        ptDurationMonths: null as number | null,
        ptRatePerSection: null as Decimal | null,
        ptStartDate: null as string | null,
        ptEndDate: null as string | null,
        ptStaffId: null as string | null,
        ptStaffName: null as string | null,
      };
    });
  }

  private calculate(
    lines: Awaited<ReturnType<ReceiptsService['loadLines']>>,
    discount: string | undefined,
    settings: { gstEnabled: boolean; pricesIncludeGst: boolean },
  ) {
    try {
      return calculateReceipt(
        lines.map(({ item, quantity, unitPrice }) => ({
          unitPrice,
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
    actor?: AuthenticatedAdmin,
  ) {
    // Lock the original receipt row so concurrent hard deletes/voids serialize cleanly.
    const [original] = await tx.$queryRaw<
      { id: string; created_by_admin_id: string | null; member_id: string | null }[]
    >`
      SELECT "id", "created_by_admin_id", "member_id"
      FROM ${RECEIPTS}
      WHERE "id" = ${originalId}::uuid
      FOR UPDATE`;
    if (!original) throw new NotFoundException('Receipt to reissue not found');
    if (actor?.role === 'STAFF' && original.created_by_admin_id !== actor.id) {
      throw new ForbiddenException('You can only reissue receipts you created.');
    }
    if (actor?.role === 'STAFF' && actor.ptEnabled) {
      const originalPtItems = await tx.receiptItem.findMany({
        where: { receiptId: originalId, ptStaffId: { not: null } },
        select: { ptStaffId: true },
      });
      if (originalPtItems.some((item) => item.ptStaffId !== actor.id)) {
        throw new ForbiddenException(
          'This receipt is assigned to a different PT staff member. Please ask an Admin to reissue it.',
        );
      }
    }
    // Already void (voided earlier, or by a concurrent reissue) is fine: the unique
    // reissued_from_id then decides whether a replacement already exists.
    const { count: _voided } = await tx.receipt.updateMany({
      where: { id: originalId, status: 'ISSUED' },
      data: {
        status: 'VOID',
        voidedAt: new Date(),
        voidReason: `Reissued: ${reason}`.slice(0, 300),
      },
    });
    return {
      id: original.id,
      memberId: original.member_id,
    };
  }
}
