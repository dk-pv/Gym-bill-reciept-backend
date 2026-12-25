import { isValidGstin } from '../settings/settings.controller.js';
import { MONEY_PATTERN, RATE_PATTERN, stableHash } from './money.js';
import { STRONG_PASSWORD_PATTERN } from './password.js';
import {
  isValidInternationalPhone,
  normalizeInternationalPhone,
  phoneLookupVariants,
} from './phone.js';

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

describe('international phone validation and normalization', () => {
  it('accepts India, UAE, USA, UK and legacy Indian numbers', () => {
    for (const v of [
      '+91 9876543210',
      '+919876543210',
      '9876543210',
      '+971 501234567',
      '+971501234567',
      '+1 4155551234',
      '+44 7700900123',
    ]) {
      expect(isValidInternationalPhone(v)).toBe(true);
    }
  });

  it('rejects duplicate plus prefixes, short numbers, and malformed inputs', () => {
    for (const v of [
      '',
      '+91 +91 9876543210',
      '+91 12345',
      '+91 919876543210',
      '+91 5876543210',
      '+1234567890123456',
      'abc',
    ]) {
      expect(isValidInternationalPhone(v)).toBe(false);
    }
  });

  it('normalizes phone numbers consistently without prepending +91 to international numbers', () => {
    expect(normalizeInternationalPhone('9876543210')).toBe('+91 9876543210');
    expect(normalizeInternationalPhone('09876543210')).toBe('+91 9876543210');
    expect(normalizeInternationalPhone('+919876543210')).toBe('+91 9876543210');
    expect(normalizeInternationalPhone('+971501234567')).toBe('+971 501234567');
    expect(normalizeInternationalPhone('+14155551234')).toBe('+1 4155551234');
    expect(phoneLookupVariants('+91 9876543210')).toEqual(
      expect.arrayContaining(['+91 9876543210', '+919876543210', '9876543210']),
    );
    expect(phoneLookupVariants('+971 501234567')).toEqual(
      expect.arrayContaining(['+971 501234567', '+971501234567']),
    );
  });
});

describe('shared STRONG_PASSWORD_PATTERN', () => {
  it('requires 8+ characters with uppercase, lowercase, and a number', () => {
    for (const ok of ['Abcdef12', 'StrongPass99!', 'aZ0xxxxx']) {
      expect(STRONG_PASSWORD_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of [
      '',
      'Ab12345',
      '12345678',
      'alllowercase1',
      'ALLUPPERCASE1',
      'NoNumbersHere!',
      'A'.repeat(201) + 'a1',
    ]) {
      expect(STRONG_PASSWORD_PATTERN.test(bad)).toBe(false);
    }
  });
});
