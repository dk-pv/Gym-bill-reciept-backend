import { addDurationYmd } from '../receipts/numbering.js';
import {
  buildSequentialSchedule,
  classifyPeriodStatus,
  formatYmdDisplay,
  isValidYmdDate,
  parseYmdUtc,
  periodsOverlap,
  resetMembershipSyncCache,
  resolveScheduleAnchor,
  syncAllMemberMemberships,
} from './membership-schedule.js';

describe('membership scheduling', () => {
  it('classifies half-open periods cleanly with zero overlap on transition day', () => {
    expect(classifyPeriodStatus('2026-12-24', '2027-12-24', '2026-12-24')).toBe('ACTIVE');
    expect(classifyPeriodStatus('2026-12-24', '2027-12-24', '2027-12-23')).toBe('ACTIVE');
    expect(classifyPeriodStatus('2026-12-24', '2027-12-24', '2027-12-24')).toBe('EXPIRED');
    expect(classifyPeriodStatus('2027-12-24', '2028-12-24', '2026-12-24')).toBe('UPCOMING');
    expect(classifyPeriodStatus('2027-12-24', '2028-12-24', '2027-12-24')).toBe('ACTIVE');
    expect(classifyPeriodStatus('2026-12-24', '2026-12-24', '2026-12-24')).toBe('ACTIVE');
    expect(classifyPeriodStatus('2026-12-24', '2026-12-24', '2026-12-25')).toBe('EXPIRED');
  });

  it('schedules three consecutive annual plans starting today', () => {
    const annual = { durationValue: 1, durationUnit: 'YEARS' as const };
    const schedule = buildSequentialSchedule(
      '2026-12-24',
      [annual, annual, annual],
      '2026-12-24',
    );
    expect(schedule).toEqual([
      { plan: annual, startYmd: '2026-12-24', expiryYmd: '2027-12-24', status: 'ACTIVE' },
      { plan: annual, startYmd: '2027-12-24', expiryYmd: '2028-12-24', status: 'UPCOMING' },
      { plan: annual, startYmd: '2028-12-24', expiryYmd: '2029-12-24', status: 'UPCOMING' },
    ]);
  });

  it('anchors additional plans at latest active/upcoming expiry or today if expired', () => {
    expect(
      resolveScheduleAnchor('2026-12-24', ['2025-12-24', '2026-11-01', null]),
    ).toBe('2026-12-24');
    expect(
      resolveScheduleAnchor('2026-12-24', ['2027-12-24', '2028-12-24']),
    ).toBe('2028-12-24');
  });

  it('coalesces concurrent bulk syncs, skips within TTL, and re-syncs immediately on IST rollover', async () => {
    resetMembershipSyncCache();
    let resolveBatch: (() => void) | undefined;
    let execCount = 0;
    const makeDb = () =>
      ({
        $executeRaw: async () => {
          execCount += 1;
          if (resolveBatch) {
            await new Promise<void>((r) => {
              resolveBatch = r;
            });
          }
          return 0;
        },
      }) as unknown as Parameters<typeof syncAllMemberMemberships>[0];

    const dbA = makeDb();
    const dbB = makeDb();

    // Concurrent calls for the same IST day coalesce into one batch (4 UPDATEs).
    let release!: () => void;
    const slowDb = {
      $executeRaw: async () => {
        execCount += 1;
        await new Promise<void>((r) => {
          release = r;
        });
        return 0;
      },
    } as unknown as Parameters<typeof syncAllMemberMemberships>[0];

    const p1 = syncAllMemberMemberships(slowDb, '2026-12-24');
    const p2 = syncAllMemberMemberships(slowDb, '2026-12-24');
    await Promise.resolve();
    release();
    // Release subsequent statements in the 4-query sequence.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setImmediate(r));
      release();
    }
    await Promise.all([p1, p2]);
    expect(execCount).toBe(4);

    // Within TTL on the same IST day: skipped completely.
    await syncAllMemberMemberships(slowDb, '2026-12-24');
    expect(execCount).toBe(4);

    // Rolling over to the next IST calendar date re-runs immediately.
    execCount = 0;
    await syncAllMemberMemberships(dbA, '2026-12-31');
    expect(execCount).toBe(4);
    await syncAllMemberMemberships(dbA, '2026-12-31');
    expect(execCount).toBe(4);
    await syncAllMemberMemberships(dbA, '2027-01-01');
    expect(execCount).toBe(8);

    // Separate Prisma client instance has isolated cache state.
    await syncAllMemberMemberships(dbB, '2027-01-01');
    expect(execCount).toBe(12);

    // Forced sync bypasses TTL.
    await syncAllMemberMemberships(dbA, '2027-01-01', { force: true });
    expect(execCount).toBe(16);

    // Transient error does not poison cache; next call retries immediately.
    let shouldFail = true;
    let errCalls = 0;
    const flakyDb = {
      $executeRaw: async () => {
        errCalls += 1;
        if (shouldFail) {
          shouldFail = false;
          throw new Error('transient');
        }
        return 0;
      },
    } as unknown as Parameters<typeof syncAllMemberMemberships>[0];
    await expect(syncAllMemberMemberships(flakyDb, '2027-01-01')).rejects.toThrow('transient');
    expect(errCalls).toBe(1);
    await syncAllMemberMemberships(flakyDb, '2027-01-01');
    expect(errCalls).toBe(5);
  });

  it('handles month-end, year-end, and leap-year boundaries consistently', () => {
    expect(addDurationYmd('2024-01-31', 1, 'MONTHS')).toBe('2024-02-29');
    expect(addDurationYmd('2025-01-31', 1, 'MONTHS')).toBe('2025-02-28');
    expect(addDurationYmd('2024-02-29', 1, 'YEARS')).toBe('2025-02-28');
    expect(addDurationYmd('2024-02-29', 4, 'YEARS')).toBe('2028-02-29');
    expect(addDurationYmd('2024-02-28', 1, 'DAYS')).toBe('2024-02-29');
    expect(addDurationYmd('2025-02-28', 1, 'DAYS')).toBe('2025-03-01');
    expect(addDurationYmd('2026-12-31', 1, 'DAYS')).toBe('2027-01-01');
    expect(addDurationYmd('2026-12-28', 1, 'WEEKS')).toBe('2027-01-04');
    expect(addDurationYmd('2026-12-31', 1, 'MONTHS')).toBe('2027-01-31');
    expect(addDurationYmd('2026-12-31', 2, 'MONTHS')).toBe('2027-02-28');

    const monthly = { durationValue: 1, durationUnit: 'MONTHS' as const };
    expect(
      buildSequentialSchedule(
        '2024-01-31',
        [monthly, monthly, monthly],
        '2024-01-31',
      ).map((p) => [p.startYmd, p.expiryYmd, p.status]),
    ).toEqual([
      ['2024-01-31', '2024-02-29', 'ACTIVE'],
      ['2024-02-29', '2024-03-29', 'UPCOMING'],
      ['2024-03-29', '2024-04-29', 'UPCOMING'],
    ]);
  });

  it('validates strict YYYY-MM-DD dates and detects half-open interval overlaps accurately', () => {
    expect(isValidYmdDate('2027-01-01')).toBe(true);
    expect(isValidYmdDate('2024-02-29')).toBe(true);
    expect(isValidYmdDate('2026-02-29')).toBe(false);
    expect(isValidYmdDate('2026-02-30')).toBe(false);
    expect(isValidYmdDate('2027-13-01')).toBe(false);
    expect(isValidYmdDate('01-01-2027')).toBe(false);
    expect(isValidYmdDate('')).toBe(false);
    expect(parseYmdUtc('2027-01-01').toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(formatYmdDisplay('2027-01-01')).toBe('01/01/2027');

    // Exact half-open boundary [2027-01-01, 2027-02-01) and [2027-02-01, 2027-03-01) do NOT overlap.
    expect(periodsOverlap('2027-01-01', '2027-02-01', '2027-02-01', '2027-03-01')).toBe(false);
    expect(periodsOverlap('2027-02-01', '2027-03-01', '2027-01-01', '2027-02-01')).toBe(false);
    // Partial and contained overlaps ARE detected.
    expect(periodsOverlap('2027-01-01', '2027-02-01', '2027-01-15', '2027-02-15')).toBe(true);
    expect(periodsOverlap('2027-01-01', '2027-04-01', '2027-02-01', '2027-03-01')).toBe(true);
    // Legacy single-day period [d, d] occupies [d, d+1).
    expect(periodsOverlap('2027-01-10', '2027-01-10', '2027-01-10', '2027-02-10')).toBe(true);
    expect(periodsOverlap('2027-01-10', '2027-01-10', '2027-01-11', '2027-02-11')).toBe(false);
  });
});
