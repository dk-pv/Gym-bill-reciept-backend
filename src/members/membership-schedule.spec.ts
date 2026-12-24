import {
  buildSequentialSchedule,
  classifyPeriodStatus,
  resolveScheduleAnchor,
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
});
