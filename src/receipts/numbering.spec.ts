import {
  financialYear,
  formatReceiptNumber,
  istDayStart,
} from './numbering.js';

describe('financialYear', () => {
  it('turns over at midnight on 1 April India time, not UTC', () => {
    expect(financialYear(new Date('2026-03-31T18:29:59Z'))).toBe('25-26'); // 23:59:59 IST, 31 Mar
    expect(financialYear(new Date('2026-03-31T18:30:00Z'))).toBe('26-27'); // 00:00 IST, 1 Apr
  });

  it('puts January to March in the financial year that began the previous April', () => {
    expect(financialYear(new Date('2027-02-15T06:00:00Z'))).toBe('26-27');
    expect(financialYear(new Date('2026-12-14T06:00:00Z'))).toBe('26-27');
  });

  it('wraps the century', () => {
    expect(financialYear(new Date('2099-06-01T00:00:00Z'))).toBe('99-00');
  });
});

describe('formatReceiptNumber', () => {
  it('pads the sequence to five digits', () => {
    expect(formatReceiptNumber('BNB', '26-27', 1)).toBe('BNB/26-27/00001');
    expect(formatReceiptNumber('BNB', '26-27', 12345)).toBe('BNB/26-27/12345');
  });
});

describe('istDayStart', () => {
  it('is midnight in India', () => {
    expect(istDayStart('2026-12-14').toISOString()).toBe(
      '2026-12-13T18:30:00.000Z',
    );
  });
});
