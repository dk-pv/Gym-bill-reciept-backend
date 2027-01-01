// Business dates are Indian dates. Asia/Kolkata is UTC+05:30 all year (no DST).
const IST_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The India calendar date of an instant, as "YYYY-MM-DD". */
export const istDate = (at: Date) => IST_DATE.format(at);

/** The instant an India calendar day ("YYYY-MM-DD") begins. */
export const istDayStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

/** Indian financial year (1 April - 31 March) containing the instant, e.g. "26-27". */
export function financialYear(at: Date): string {
  const [year, month] = istDate(at).split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  const yy = (n: number) => String(n % 100).padStart(2, '0');
  return `${yy(start)}-${yy(start + 1)}`;
}

/** e.g. BNB/26-27/00001 */
export const formatReceiptNumber = (
  prefix: string,
  fy: string,
  sequence: number,
) => `${prefix}/${fy}/${String(sequence).padStart(5, '0')}`;

/** Adds a plan duration to an India calendar date ("YYYY-MM-DD"). */
export function addDurationYmd(
  startYmd: string,
  value: number,
  unit: 'DAYS' | 'WEEKS' | 'MONTHS' | 'YEARS',
): string {
  const [y, m, d] = startYmd.split('-').map(Number);
  if (unit === 'DAYS') {
    return new Date(Date.UTC(y, m - 1, d + value)).toISOString().slice(0, 10);
  }
  if (unit === 'WEEKS') {
    return new Date(Date.UTC(y, m - 1, d + value * 7))
      .toISOString()
      .slice(0, 10);
  }
  const months = unit === 'YEARS' ? value * 12 : value;
  const rawMonth = m - 1 + months;
  const targetYear = y + Math.floor(rawMonth / 12);
  const targetMonth = ((rawMonth % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth, Math.min(d, maxDay)))
    .toISOString()
    .slice(0, 10);
}

/**
 * Inclusive validity end date for Personal Training ("YYYY-MM-DD").
 * Adds `durationMonths` calendar months (clamping month-end / leap-day cleanly)
 * and subtracts 1 calendar day:
 * - 2027-01-01 + 1 month  -> 2027-01-31
 * - 2027-01-15 + 3 months -> 2027-04-14
 */
export function computePtValidUntil(
  startYmd: string,
  durationMonths: number,
): string {
  const nextCycleYmd = addDurationYmd(startYmd, durationMonths, 'MONTHS');
  return addDurationYmd(nextCycleYmd, -1, 'DAYS');
}
