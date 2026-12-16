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
