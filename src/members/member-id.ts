import { Prisma } from '../generated/prisma/client.js';
import type {
  DurationUnit,
  MemberIdYearMode,
} from '../generated/prisma/enums.js';
import { DB_SCHEMA } from '../database/prisma.service.js';
import { financialYear, istDate } from '../receipts/numbering.js';

export interface MemberIdFormat {
  prefix: string;
  separator: string;
  digits: number;
  startNumber: number;
  yearMode: MemberIdYearMode;
}

const MEMBER_ID_COUNTERS = Prisma.raw(`"${DB_SCHEMA}"."member_id_counters"`);
const ISSUED_MEMBER_CODES = Prisma.raw(`"${DB_SCHEMA}"."issued_member_codes"`);
const MEMBERS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."members"`);

export function memberIdScopeKey(
  yearMode: MemberIdYearMode,
  at = new Date(),
): string {
  if (yearMode === 'CALENDAR_YEAR') {
    return `CY:${istDate(at).slice(0, 4)}`;
  }
  if (yearMode === 'FINANCIAL_YEAR') {
    return `FY:${financialYear(at)}`;
  }
  return 'GLOBAL';
}

export function memberIdYearSegment(
  yearMode: MemberIdYearMode,
  at = new Date(),
): string | undefined {
  if (yearMode === 'CALENDAR_YEAR') return istDate(at).slice(0, 4);
  if (yearMode === 'FINANCIAL_YEAR') return financialYear(at);
  return undefined;
}

export function formatMemberId(
  fmt: Pick<MemberIdFormat, 'prefix' | 'separator' | 'digits' | 'yearMode'>,
  sequence: number,
  at = new Date(),
): string {
  const year = memberIdYearSegment(fmt.yearMode, at);
  const seq = String(sequence).padStart(fmt.digits, '0');
  return [fmt.prefix, year, seq].filter(Boolean).join(fmt.separator);
}

/**
 * Atomically allocates and permanently reserves the next unused Member ID inside `tx`.
 * Skips any code that was previously issued or manually assigned so Member IDs are never reused.
 */
export async function allocateMemberId(
  tx: Prisma.TransactionClient,
  fmt: MemberIdFormat,
  at = new Date(),
): Promise<string> {
  const scope = memberIdScopeKey(fmt.yearMode, at);
  const start = Math.max(1, fmt.startNumber);

  // Guard loop in case manually edited member codes collide with upcoming sequence values.
  for (let i = 0; i < 1000; i++) {
    const [{ last_number }] = await tx.$queryRaw<{ last_number: number }[]>`
      INSERT INTO ${MEMBER_ID_COUNTERS} ("scope_key", "last_number")
      VALUES (${scope}, ${start})
      ON CONFLICT ("scope_key")
      DO UPDATE SET "last_number" = GREATEST(${MEMBER_ID_COUNTERS}."last_number" + 1, ${start})
      RETURNING "last_number"`;

    const candidate = formatMemberId(fmt, last_number, at);
    const existing = await tx.$queryRaw<{ taken: boolean }[]>`
      SELECT (
        EXISTS(SELECT 1 FROM ${ISSUED_MEMBER_CODES} WHERE UPPER("member_code") = UPPER(${candidate}))
        OR EXISTS(SELECT 1 FROM ${MEMBERS_TABLE} WHERE UPPER("member_code") = UPPER(${candidate}))
      ) AS "taken"`;
    if (!existing[0]?.taken) {
      await tx.$executeRaw`
        INSERT INTO ${ISSUED_MEMBER_CODES} ("member_code") VALUES (${candidate})
        ON CONFLICT ("member_code") DO NOTHING`;
      return candidate;
    }
  }
  throw new Error('Unable to allocate unique member code');
}

/** Claims a manually specified member code in the permanent registry inside a transaction. */
export async function reserveManualMemberCode(
  tx: Prisma.TransactionClient,
  memberCode: string,
): Promise<boolean> {
  const taken = await tx.$queryRaw<{ taken: boolean }[]>`
    SELECT (
      EXISTS(SELECT 1 FROM ${ISSUED_MEMBER_CODES} WHERE UPPER("member_code") = UPPER(${memberCode}))
      OR EXISTS(SELECT 1 FROM ${MEMBERS_TABLE} WHERE UPPER("member_code") = UPPER(${memberCode}))
    ) AS "taken"`;
  if (taken[0]?.taken) return false;
  await tx.$executeRaw`
    INSERT INTO ${ISSUED_MEMBER_CODES} ("member_code") VALUES (${memberCode})
    ON CONFLICT ("member_code") DO NOTHING`;
  return true;
}

/** Computes a plan's default expiry date (UTC midnight) from a start date. */
export function computeExpiryDate(
  startDate: Date,
  durationValue: number,
  durationUnit: DurationUnit,
): Date {
  const y = startDate.getUTCFullYear();
  const m = startDate.getUTCMonth();
  const d = startDate.getUTCDate();

  if (durationUnit === 'DAYS') {
    return new Date(Date.UTC(y, m, d + durationValue));
  }
  if (durationUnit === 'WEEKS') {
    return new Date(Date.UTC(y, m, d + durationValue * 7));
  }
  const targetMonths = durationUnit === 'YEARS' ? durationValue * 12 : durationValue;
  const rawMonth = m + targetMonths;
  const targetYear = y + Math.floor(rawMonth / 12);
  const targetMonth = ((rawMonth % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth, Math.min(d, maxDay)));
}
