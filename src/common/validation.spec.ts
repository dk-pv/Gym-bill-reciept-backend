import { isValidGstin } from '../settings/settings.controller.js';
import { MONEY_PATTERN, RATE_PATTERN, stableHash } from './money.js';

describe('isValidGstin', () => {
  it('accepts a GSTIN with a correct check character', () => {
    expect(isValidGstin('27AAPFU0939F1ZV')).toBe(true);
  });

  it('rejects typos, wrong check characters and bad formats', () => {
    expect(isValidGstin('27AAPFU0939F1ZA')).toBe(false); // wrong check char
    expect(isValidGstin('27AAPFU0939F2ZV')).toBe(false); // changed digit
    expect(isValidGstin('27aapfu0939f1zv')).toBe(false);
    expect(isValidGstin('27AAPFU0939F1Z')).toBe(false);
  });
});

describe('stableHash', () => {
  it('ignores object key order but not values', () => {
    const a = stableHash({ x: 1, nested: { b: 2, a: [1, 2] } });
    expect(stableHash({ nested: { a: [1, 2], b: 2 }, x: 1 })).toBe(a);
    expect(stableHash({ x: 1, nested: { b: 2, a: [2, 1] } })).not.toBe(a);
  });
});

describe('money and rate patterns', () => {
  it('accepts rupee amounts with at most two decimals', () => {
    expect(
      ['0', '1499', '1499.5', '1499.50'].every((v) => MONEY_PATTERN.test(v)),
    ).toBe(true);
    expect(
      ['-1', '1.234', '1e3', '', ' 1'].some((v) => MONEY_PATTERN.test(v)),
    ).toBe(false);
  });

  it('accepts GST rates from 0 to 100', () => {
    expect(
      ['0', '0.25', '5', '18', '100', '100.00'].every((v) =>
        RATE_PATTERN.test(v),
      ),
    ).toBe(true);
    expect(
      ['100.5', '101', '-5', '18.123'].some((v) => RATE_PATTERN.test(v)),
    ).toBe(false);
  });
});
