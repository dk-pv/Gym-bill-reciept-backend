import { PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  CardType,
  PaymentMethod,
  ReceiptStatus,
} from '../generated/prisma/enums.js';
import { MONEY_PATTERN } from '../common/money.js';
import { IsInternationalPhone } from '../common/phone.js';
import { ReceiptText } from './receipt-fonts.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
export const CARD_LAST_FOUR_PATTERN = /^\d{4}$/;
export const UPI_ID_PATTERN = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/;
const ACTIVE_PAYMENT_METHODS = ['CASH', 'CARD', 'UPI'] as const;
const MONEY_MESSAGE = {
  message: '$property must be an amount like "500" or "499.50"',
};

export class ReceiptLineDto {
  /** Set to "PERSONAL_TRAINING" for the independent Personal Training service. */
  @IsOptional()
  @IsIn(['PERSONAL_TRAINING'])
  itemType?: 'PERSONAL_TRAINING';
  /** Omit when adding Personal Training or a manual custom receipt item. */
  @IsOptional() @IsUUID() catalogueItemId?: string;
  /** Manual custom item description (only valid when catalogueItemId is omitted). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'Item description must not be blank' })
  @ReceiptText()
  customName?: string;
  @IsInt() @Min(1) @Max(1000) quantity: number;
  /** Rejected on server for catalogue items; required (> 0) for manual custom items. */
  @IsOptional()
  @Matches(MONEY_PATTERN, {
    message: 'unitPrice must be an amount like "3500" or "3500.00"',
  })
  unitPrice?: string;
  /** Required for independent Personal Training: UUID of an active PT-enabled STAFF account. */
  @IsOptional()
  @IsUUID('all', { message: 'Please select a PT staff member.' })
  ptStaffId?: string;
  /** Required for Personal Training (VARIABLE-priced plans): number of sections. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  ptSections?: number;
  /** Required for Personal Training (VARIABLE-priced plans): duration in months (1-12). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  ptDurationMonths?: number;
  /** India calendar date (YYYY-MM-DD) for Personal Training start; defaults to today (IST) if omitted. */
  @IsOptional()
  @Matches(DATE_ONLY, {
    message: 'PT Start Date must be a valid YYYY-MM-DD date.',
  })
  @IsISO8601(
    { strict: true },
    { message: 'PT Start Date is not a valid calendar date.' },
  )
  ptStartDate?: string;
}

/** Fixed prices and totals are always computed on the server from database records. */
export class CreateReceiptDto {
  /** Required for membership and product receipts; optional only for PT-only walk-in receipts. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === '' || value === null ? undefined : value,
  )
  @IsUUID('all', { message: 'Please select a member before creating a receipt.' })
  memberId?: string;
  @IsOptional() @IsUUID() membershipPlanId?: string;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === '' ? undefined : value,
  )
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, { message: 'memberName must not be blank' })
  @ReceiptText()
  memberName?: string;
  @IsOptional() @IsString() @Length(1, 40) @ReceiptText() memberCode?: string;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsInternationalPhone(
    'memberPhone must be a valid mobile number (include country code like +91 or +971)',
  )
  memberPhone?: string;
  @IsOptional() @IsString() @Length(1, 60) @ReceiptText() membershipType?: string;
  /** India calendar date, YYYY-MM-DD. Defaults to today (IST) for FIXED plans when omitted. */
  @IsOptional()
  @Matches(DATE_ONLY, {
    message: 'Membership Start Date must be a valid YYYY-MM-DD date.',
  })
  @IsISO8601(
    { strict: true },
    { message: 'Membership Start Date is not a valid calendar date.' },
  )
  membershipStart?: string;
  @IsOptional()
  @Matches(DATE_ONLY, {
    message: 'membershipEnd must be a valid YYYY-MM-DD date.',
  })
  @IsISO8601(
    { strict: true },
    { message: 'membershipEnd is not a valid calendar date.' },
  )
  membershipEnd?: string;
  /**
   * Optional optimistic-concurrency guard: the effective membership start date
   * the user saw and confirmed in the preview. If concurrent activity or an
   * existing schedule resolves to a different start date, the server returns
   * 409 Conflict (MEMBERSHIP_SCHEDULE_CHANGED) instead of substituting silently.
   */
  @IsOptional()
  @Matches(DATE_ONLY, {
    message: 'expectedMembershipStart must be a valid YYYY-MM-DD date.',
  })
  @IsISO8601(
    { strict: true },
    { message: 'expectedMembershipStart is not a valid calendar date.' },
  )
  expectedMembershipStart?: string;

  @IsArray({
    message: 'Please add at least one plan or product to the receipt.',
  })
  @ArrayMinSize(1, {
    message: 'Please add at least one plan or product to the receipt.',
  })
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReceiptLineDto)
  items: ReceiptLineDto[];

  /** Flat discount in rupees on the whole receipt. */
  @IsOptional() @Matches(MONEY_PATTERN, MONEY_MESSAGE) discount?: string;
  @IsIn(ACTIVE_PAYMENT_METHODS) paymentMethod: PaymentMethod;
  @IsOptional() @IsEnum(CardType) cardType?: CardType;
  @IsOptional()
  @IsString()
  @Matches(CARD_LAST_FOUR_PATTERN, {
    message: 'cardLastFour must be exactly 4 numeric digits',
  })
  cardLastFour?: string;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(100)
  @ReceiptText()
  @Matches(UPI_ID_PATTERN, {
    message: 'upiId must be a valid UPI ID (e.g. name@okaxis)',
  })
  upiId?: string;
  @IsOptional() @IsBoolean() showPaymentDetails?: boolean;
  /** Defaults to the total. Must be at least the total; only cash may include change. */
  @IsOptional() @Matches(MONEY_PATTERN, MONEY_MESSAGE) amountReceived?: string;
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) notes?: string;
  /** `quoteHash` of the quote the user confirmed; saving fails with 409 if it is no longer current. */
  @Matches(/^[0-9a-f]{64}$/, {
    message: 'quoteHash must be the quoteHash of a current quote',
  })
  quoteHash: string;
}

export class QuoteReceiptDto extends PickType(CreateReceiptDto, [
  'items',
  'discount',
  'amountReceived',
] as const) {}

export class VoidReceiptDto {
  @IsString() @Length(3, 300) @ReceiptText() reason: string;
}

export class DeleteReceiptDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Matches(/\S/, { message: 'Deletion reason must not be blank' })
  @Length(1, 300)
  @Matches(/^\P{Cc}*$/u, {
    message: 'Deletion reason must not contain control characters',
  })
  reason: string;
}

/** The corrected receipt plus the reason the original is being voided. */
export class ReissueReceiptDto extends CreateReceiptDto {
  @IsString() @Length(3, 300) @ReceiptText() reason: string;
}

export class ListReceiptsQuery {
  /** India calendar date, inclusive. */
  @IsOptional() @Matches(DATE_ONLY) @IsISO8601({ strict: true }) from?: string;
  /** India calendar date, inclusive. */
  @IsOptional() @Matches(DATE_ONLY) @IsISO8601({ strict: true }) to?: string;
  /** Receipt number, member name, member ID or phone. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(/^\P{Cc}*$/u, { message: 'q must not contain control characters' })
  q?: string;
  @IsOptional() @IsEnum(ReceiptStatus) status?: ReceiptStatus;
  @IsOptional() @IsEnum(PaymentMethod) paymentMethod?: PaymentMethod;
  @IsOptional() @IsUUID() membershipPlanId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page: number = 1;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize: number = 20;
}
