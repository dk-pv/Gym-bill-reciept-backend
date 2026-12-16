import { Decimal } from '../common/money.js';
import { calculateReceipt } from './calculator.js';

const D = (v: string | number) => new Decimal(v);
const line = (price: string, quantity = 1, rate = '0') => ({
  unitPrice: D(price),
  quantity,
  gstRate: D(rate),
});
const NO_GST = { gstEnabled: false, pricesIncludeGst: true };
const INCLUSIVE = { gstEnabled: true, pricesIncludeGst: true };
const EXCLUSIVE = { gstEnabled: true, pricesIncludeGst: false };
const s = (d: Decimal) => d.toFixed(2);
const sum = (ds: Decimal[]) => ds.reduce((a, b) => a.add(b), D(0));

describe('calculateReceipt', () => {
  it('sums quantity x price and subtracts the discount without GST', () => {
    const r = calculateReceipt(
      [line('1500', 2), line('499.50')],
      D('100'),
      NO_GST,
    );
    expect(s(r.subtotal)).toBe('3499.50');
    expect(s(r.discount)).toBe('100.00');
    expect(s(r.taxableAmount)).toBe('3399.50');
    expect(s(r.cgstAmount)).toBe('0.00');
    expect(s(r.total)).toBe('3399.50');
  });

  it('ignores catalogue GST rates while GST mode is off', () => {
    const r = calculateReceipt([line('1180', 1, '18')], D(0), NO_GST);
    expect(s(r.total)).toBe('1180.00');
    expect(s(r.lines[0].gstRate)).toBe('0.00');
  });

  it('spreads the discount in proportion and to the exact paisa', () => {
    const r = calculateReceipt(
      [line('100'), line('100'), line('100')],
      D('100'),
      NO_GST,
    );
    expect(r.lines.map((l) => s(l.discount))).toEqual([
      '33.34',
      '33.33',
      '33.33',
    ]);
    expect(s(sum(r.lines.map((l) => l.discount)))).toBe('100.00');
  });

  it('extracts GST from tax-inclusive prices without changing the total', () => {
    const r = calculateReceipt([line('1180', 1, '18')], D(0), INCLUSIVE);
    expect(
      [r.taxableAmount, r.cgstAmount, r.sgstAmount, r.total].map(s),
    ).toEqual(['1000.00', '90.00', '90.00', '1180.00']);
  });

  it('adds GST on top of tax-exclusive prices', () => {
    const r = calculateReceipt([line('1000', 1, '18')], D(0), EXCLUSIVE);
    expect(
      [r.taxableAmount, r.cgstAmount, r.sgstAmount, r.total].map(s),
    ).toEqual(['1000.00', '90.00', '90.00', '1180.00']);
  });

  it('applies GST to the discounted value', () => {
    const r = calculateReceipt([line('1000', 1, '18')], D('100'), EXCLUSIVE);
    expect([r.taxableAmount, r.cgstAmount, r.total].map(s)).toEqual([
      '900.00',
      '81.00',
      '1062.00',
    ]);
  });

  it('rounds each GST half to paise and keeps CGST equal to SGST', () => {
    const r = calculateReceipt([line('999', 1, '18')], D(0), INCLUSIVE);
    expect(
      [r.cgstAmount, r.sgstAmount, r.taxableAmount, r.total].map(s),
    ).toEqual(['76.19', '76.19', '846.62', '999.00']);
  });

  it('handles a different GST rate on each line', () => {
    const r = calculateReceipt(
      [line('500', 1, '5'), line('1000', 1, '18')],
      D(0),
      EXCLUSIVE,
    );
    expect(s(r.cgstAmount)).toBe('102.50');
    expect(s(r.total)).toBe('1705.00');
  });

  it('allows a 100% discount and rejects anything above the subtotal', () => {
    expect(s(calculateReceipt([line('100')], D('100'), NO_GST).total)).toBe(
      '0.00',
    );
    expect(() => calculateReceipt([line('100')], D('100.01'), NO_GST)).toThrow(
      RangeError,
    );
  });

  it('never loses or invents a paisa (randomised)', () => {
    const rnd = (max: number) => Math.floor(Math.random() * max);
    for (let n = 0; n < 500; n++) {
      const lines = Array.from({ length: 1 + rnd(5) }, () =>
        line(
          `${rnd(5000)}.${String(rnd(100)).padStart(2, '0')}`,
          1 + rnd(4),
          ['0', '5', '12', '18', '28'][rnd(5)],
        ),
      );
      const subtotal = sum(lines.map((l) => l.unitPrice.mul(l.quantity)));
      const discount = subtotal
        .mul(Math.random())
        .toDecimalPlaces(2, Decimal.ROUND_DOWN);
      const mode = [NO_GST, INCLUSIVE, EXCLUSIVE][rnd(3)];
      const r = calculateReceipt(lines, discount, mode);

      expect(s(sum(r.lines.map((l) => l.discount)))).toBe(s(discount));
      expect(s(sum(r.lines.map((l) => l.lineTotal)))).toBe(s(r.total));
      expect(s(r.taxableAmount.add(r.cgstAmount).add(r.sgstAmount))).toBe(
        s(r.total),
      );
      for (const l of r.lines) {
        expect(l.discount.gte(0) && l.discount.lte(l.amount)).toBe(true);
      }
      if (mode !== EXCLUSIVE)
        expect(s(r.total)).toBe(s(subtotal.sub(discount)));
    }
  });
});
