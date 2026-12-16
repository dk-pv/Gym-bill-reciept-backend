import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';

export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;

/** Money travels as a string ("1499" or "1499.50") so it never passes through a float. */
export const MONEY_PATTERN = /^\d{1,10}(\.\d{1,2})?$/;
/** Percentage 0-100 with up to two decimals. */
export const RATE_PATTERN = /^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/;

/** Rounds to paise, half away from zero. */
export const toPaise = (d: Decimal) =>
  d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** SHA-256 of a JSON value with object keys sorted, so key order never changes the hash. */
export function stableHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
  return createHash('sha256').update(canonical).digest('hex');
}
