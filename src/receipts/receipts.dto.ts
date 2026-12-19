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
  SheetSyncStatus,
} from '../generated/prisma/enums.js';
import { MONEY_PATTERN } from '../common/money.js';
import { PHONE_PATTERN } from '../settings/settings.controller.js';
import { ReceiptText } from './receipt-fonts.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
export const CARD_LAST_FOUR_PATTERN = /^\d{4}$/;
export const UPI_ID_PATTERN = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/;
const ACTIVE_PAYMENT_METHODS = ['CASH', 'CARD', 'UPI'] as const;
const MONEY_MESSAGE = {
  message: '$property must be an amount like "500" or "499.50"',
};

export class ReceiptLineDto {
  @IsUUID() catalogueItemId: string;
  @IsInt() @Min(1) @Max(1000) quantity: number;
}

/** Prices and totals are never accepted from the client: only item ids and quantities. */
export class CreateReceiptDto {
  @IsString() @Length(1, 120) @ReceiptText() memberName: string;
  @IsOptional() @IsString() @Length(1, 40) @ReceiptText() memberCode?: string;
  @IsOptional()
  @Matches(PHONE_PATTERN, {
    message: 'memberPhone must be 10-13 digits, optionally starting with +',
  })
  memberPhone?: string;
  @IsOptional() @IsString() @Length(1, 60) @ReceiptText() membershipType?: string;
  /** India calendar date, YYYY-MM-DD. */
  @IsOptional()
  @Matches(DATE_ONLY)
  @IsISO8601({ strict: true })
  membershipStart?: string;
  @IsOptional()
  @Matches(DATE_ONLY)
  @IsISO8601({ strict: true })
  membershipEnd?: string;

  @IsArray()
  @ArrayMinSize(1)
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

/** Unsaved receipt payload for generating an 80 mm / A4 PDF without consuming a receipt number. */
export class DraftReceiptPdfDto extends QuoteReceiptDto {
  @IsOptional() @IsString() @MaxLength(120) @ReceiptText() memberName?: string;
  @IsOptional() @IsString() @Length(1, 40) @ReceiptText() memberCode?: string;
  @IsOptional()
  @Matches(PHONE_PATTERN, {
    message: 'memberPhone must be 10-13 digits, optionally starting with +',
  })
  memberPhone?: string;
  @IsOptional() @IsString() @Length(1, 60) @ReceiptText() membershipType?: string;
  @IsOptional()
  @Matches(DATE_ONLY)
  @IsISO8601({ strict: true })
  membershipEnd?: string;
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
  @IsOptional() @IsString() @MaxLength(300) @ReceiptText(true) notes?: string;
  @IsOptional() @IsUUID() reissuedFromId?: string;
}

export class VoidReceiptDto {
  @IsString() @Length(3, 300) @ReceiptText() reason: string;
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
  @IsOptional() @IsEnum(SheetSyncStatus) sheetStatus?: SheetSyncStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page: number = 1;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize: number = 20;
}
