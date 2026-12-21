import {
  computeExpiryDate,
  formatMemberId,
  memberIdScopeKey,
} from './member-id.js';

describe('member-id formatting & expiry helpers', () => {
  const at = new Date('2026-12-19T06:00:00Z');

  it('formats all configurable Member ID styles cleanly', () => {
    expect(
      formatMemberId(
        { prefix: 'BNB', separator: '-', digits: 4, yearMode: 'NONE' },
        1,
        at,
      ),
    ).toBe('BNB-0001');

    expect(
      formatMemberId(
        { prefix: 'BNB', separator: '/', digits: 4, yearMode: 'NONE' },
        1,
        at,
      ),
    ).toBe('BNB/0001');

    expect(
      formatMemberId(
        {
          prefix: 'BNB',
          separator: '/',
          digits: 4,
          yearMode: 'FINANCIAL_YEAR',
        },
        1,
        at,
      ),
    ).toBe('BNB/26-27/0001');

    expect(
      formatMemberId(
        { prefix: 'MEM', separator: '-', digits: 5, yearMode: 'CALENDAR_YEAR' },
        1,
        at,
      ),
    ).toBe('MEM-2026-00001');
  });

  it('derives independent counter scope keys per year mode', () => {
    expect(memberIdScopeKey('NONE', at)).toBe('GLOBAL');
    expect(memberIdScopeKey('CALENDAR_YEAR', at)).toBe('CY:2026');
    expect(memberIdScopeKey('FINANCIAL_YEAR', at)).toBe('FY:26-27');
    expect(
      memberIdScopeKey('FINANCIAL_YEAR', new Date('2027-02-15T06:00:00Z')),
    ).toBe('FY:26-27');
  });

  it('computes plan expiry dates safely across month ends and leap years', () => {
    expect(
      computeExpiryDate(new Date('2026-01-31T00:00:00Z'), 1, 'MONTHS')
        .toISOString()
        .slice(0, 10),
    ).toBe('2026-02-28');
    expect(
      computeExpiryDate(new Date('2026-03-01T00:00:00Z'), 3, 'MONTHS')
        .toISOString()
        .slice(0, 10),
    ).toBe('2026-06-01');
    expect(
      computeExpiryDate(new Date('2026-03-01T00:00:00Z'), 1, 'YEARS')
        .toISOString()
        .slice(0, 10),
    ).toBe('2027-03-01');
    expect(
      computeExpiryDate(new Date('2026-03-01T00:00:00Z'), 2, 'WEEKS')
        .toISOString()
        .slice(0, 10),
    ).toBe('2026-03-15');
    expect(
      computeExpiryDate(new Date('2026-03-01T00:00:00Z'), 10, 'DAYS')
        .toISOString()
        .slice(0, 10),
    ).toBe('2026-03-11');
  });
});
