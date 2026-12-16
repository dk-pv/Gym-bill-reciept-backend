import { Decimal, toPaise } from '../common/money.js';

export interface PricedLine {
  unitPrice: Decimal;
  quantity: number;
  gstRate: Decimal;
}

export interface TaxMode {
  gstEnabled: boolean;
  /** Catalogue prices already include GST (tax is carved out, total unchanged). */
  pricesIncludeGst: boolean;
}

export interface CalculatedLine {
  amount: Decimal;
  discount: Decimal;
  gstRate: Decimal;
  taxableValue: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  lineTotal: Decimal;
}

export interface CalculatedReceipt {
  lines: CalculatedLine[];
  subtotal: Decimal;
  discount: Decimal;
  taxableAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  total: Decimal;
}

const ZERO = new Decimal(0);
/** Largest receipt subtotal (₹1 crore): far above any gym bill, well inside DECIMAL(12,2). */
export const MAX_SUBTOTAL = new Decimal(10_000_000);
const sum = (values: Decimal[]) => values.reduce((a, b) => a.add(b), ZERO);

/**
 * All receipt money maths, in exact decimals rounded to paise.
 *
 * The discount is a flat amount on the whole receipt, spread over the lines in
 * proportion to their amount (the largest line absorbs the rounding) so every line
 * has a correct taxable value. GST is split into equal CGST and SGST halves
 * (intra-state supply). With GST disabled every rate is treated as 0.
 */
export function calculateReceipt(
  lines: PricedLine[],
  discount: Decimal,
  mode: TaxMode,
): CalculatedReceipt {
  const amounts = lines.map((l) => toPaise(l.unitPrice.mul(l.quantity)));
  const subtotal = sum(amounts);
  if (subtotal.gt(MAX_SUBTOTAL)) {
    throw new RangeError('The receipt subtotal cannot exceed ₹1,00,00,000');
  }
  if (discount.isNegative() || discount.gt(subtotal)) {
    throw new RangeError('Discount must be between 0 and the subtotal');
  }

  const shares = amounts.map((a) =>
    subtotal.isZero() ? ZERO : toPaise(discount.mul(a).div(subtotal)),
  );
  const largest = amounts.findIndex((a) => a.eq(Decimal.max(...amounts)));
  shares[largest] = shares[largest].add(discount.sub(sum(shares)));

  const calculated = lines.map((line, i): CalculatedLine => {
    const net = amounts[i].sub(shares[i]);
    const rate = mode.gstEnabled ? line.gstRate : ZERO;
    const half = mode.pricesIncludeGst
      ? toPaise(net.mul(rate).div(rate.add(100).mul(2)))
      : toPaise(net.mul(rate).div(200));
    const taxableValue = mode.pricesIncludeGst ? net.sub(half.mul(2)) : net;
    return {
      amount: amounts[i],
      discount: shares[i],
      gstRate: rate,
      taxableValue,
      cgstAmount: half,
      sgstAmount: half,
      lineTotal: taxableValue.add(half.mul(2)),
    };
  });

  return {
    lines: calculated,
    subtotal,
    discount,
    taxableAmount: sum(calculated.map((l) => l.taxableValue)),
    cgstAmount: sum(calculated.map((l) => l.cgstAmount)),
    sgstAmount: sum(calculated.map((l) => l.sgstAmount)),
    total: sum(calculated.map((l) => l.lineTotal)),
  };
}
