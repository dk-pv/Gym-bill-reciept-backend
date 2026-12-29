import { inflateSync } from 'node:zlib';
import { Decimal } from '../common/money.js';
import {
  fontRuns,
  receiptTextProblem,
  unsupportedCharacters,
} from './receipt-fonts.js';
import { layoutReceipt, renderReceiptPdf, type Page, type Prim } from './receipt-pdf.js';
import type { ReceiptDetail } from './receipts.service.js';

const D = (v: string | number) => new Decimal(v);
const item = (n: number, name: string, price = '1499.50', quantity = 3) => ({
  id: `i${n}`,
  lineNo: n,
  name,
  unitPrice: D(price),
  quantity,
  amount: D(price).mul(quantity),
  gstRate: D(0),
  sacCode: null,
});

function receipt(extra: Partial<Record<string, unknown>> = {}) {
  return {
    receiptNumber: 'BNB/26-27/00042',
    issuedAt: new Date('2026-12-15T13:15:00Z'),
    status: 'ISSUED',
    paperWidthMm: 80,
    gstApplied: false,
    pricesIncludeGst: true,
    issuer: {
      businessName: 'BAR N BOX',
      address: '506, Cyclekaravattam, Meyyanur,\nSalem, Tamil Nadu - 636004.',
      phone: '(+91) 96457 84580',
      logoSha256: null,
      gstin: null,
      gstLegalName: null,
      receiptFooter: 'KEEP PUSHING YOUR LIMITS!\nwww.barnbox.com',
    },
    memberName: 'Asha Menon',
    memberCode: 'BNB-0142',
    memberPhone: null,
    membershipType: 'Monthly',
    membershipStart: null,
    membershipEnd: new Date('2027-01-14'),
    items: [item(1, 'Monthly membership', '1500', 1)],
    subtotal: D('1500'),
    discount: D('0'),
    taxableAmount: D('1500'),
    cgstAmount: D('0'),
    sgstAmount: D('0'),
    total: D('1500'),
    paymentMethod: 'CASH',
    amountReceived: D('2000'),
    changeDue: D('500'),
    notes: null,
    voidReason: null,
    reissuedFrom: null,
    ...extra,
  } as unknown as ReceiptDetail;
}

const texts = (page: Page) =>
  page.prims.filter((p) => p.t === 'text') as Extract<
    Page['prims'][number],
    { t: 'text' }
  >[];

/** Every text box stays on its page and no two text boxes on a page overlap. */
function expectClean(pages: Page[]) {
  for (const page of pages) {
    const boxes = texts(page).map((t) => ({
      t,
      x1: t.x,
      x2: t.x + t.width,
      y1: t.y - t.size,
      y2: t.y + t.size * 0.3,
    }));
    for (const b of boxes) {
      expect(b.x1).toBeGreaterThanOrEqual(page.paper.x);
      expect(b.x2).toBeLessThanOrEqual(page.paper.x + page.paper.w + 0.01);
      expect(b.y2).toBeLessThanOrEqual(page.paper.y + page.paper.h + 0.01);
      expect(b.y2).toBeLessThanOrEqual(page.height);
    }
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        const overlap =
          a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
        expect(overlap, `"${a.t.text}" overlaps "${b.t.text}"`).toBe(false);
      }
    }
  }
}

describe('receipt PDF layout', () => {
  it('keeps long names and membership types clear of their labels on 80 mm', () => {
    const pages = layoutReceipt(
      receipt({
        memberName: 'Venkataraghavan Subramaniam Ramachandran Iyer Krishnamurthy',
        memberCode: 'BNB-LONG-MEMBER-IDENTIFIER-0000123456789',
        membershipType:
          'Annual premium membership with personal training and diet plan',
        items: [item(1, 'A'.repeat(90), '1500', 1)],
      }),
      'thermal',
    );
    expect(pages).toHaveLength(1);
    expect(pages[0].width).toBeCloseTo(226.77, 1);
    expectClean(pages);
  });

  it('continues a long A4 receipt on new pages between whole items', () => {
    const items = Array.from({ length: 50 }, (_, i) =>
      item(i + 1, `Line item number ${i + 1} with a fairly long description`),
    );
    const pages = layoutReceipt(receipt({ items }), 'a4');
    expect(pages.length).toBeGreaterThan(1);
    expectClean(pages);
    for (const it of items) {
      // The item's whole label, wrapped over lines, and its amount are on one page.
      const label = `3 x LINE ITEM NUMBER ${it.lineNo} WITH A FAIRLY LONG DESCRIPTION @ ₹1499.50 ₹4498.50`;
      expect(
        pages.some((p) => texts(p).map((t) => t.text).join(' ').includes(label)),
        label,
      ).toBe(true);
    }
    expect(texts(pages[1])[0].text).toBe('BAR N BOX receipt (continued)');
    expect(texts(pages.at(-1)!).some((t) => t.text === 'TOTAL')).toBe(true);
  });

  it('keeps related rows together and never strands a divider on A4', () => {
    const together = (pages: Page[], labels: string[]) =>
      new Set(labels.map((l) => pages.findIndex((p) => texts(p).some((t) => t.text === l)))).size === 1;
    const top = (p: Page) => [...p.prims].sort((a, b) => a.y - b.y);
    // Every length from 1 to 50 items, so a page break falls at each point it can.
    for (let n = 1; n <= 50; n++) {
      const items = Array.from({ length: n }, (_, i) => item(i + 1, `Item ${i + 1}`));
      const pages = layoutReceipt(receipt({ items }), 'a4');
      expect(together(pages, ['Subtotal', 'Discount', 'TOTAL']), `${n} items: totals split`).toBe(true);
      expect(together(pages, ['PAYMENT', 'CASH', 'CHANGE']), `${n} items: payment split`).toBe(true);
      expect(together(pages, ['KEEP PUSHING YOUR LIMITS!', 'www.barnbox.com']), `${n} items: footer split`).toBe(true);
      for (const [i, page] of pages.entries()) {
        const prims = top(page);
        expect(prims.at(-1)!.t, `${n} items: page ${i + 1} ends with a divider`).not.toBe('rule');
        // A continued page: its heading, one divider, then content.
        if (i) expect(prims.slice(0, 3).map((x) => x.t), `${n} items: page ${i + 1}`).toEqual(['text', 'rule', 'text']);
      }
    }
  }, 30_000); // 50 layouts with font shaping

  it('breaks a long member ID after its dashes, and keeps all of it', () => {
    /** The "MEMBER ID: …" lines, and the ID they spell. */
    const idLines = (memberCode: string) => {
      const page = layoutReceipt(receipt({ memberCode }), 'thermal')[0];
      expectClean([page]);
      const lines = texts(page).map((t) => t.text);
      const from = lines.findIndex((l) => l.startsWith('MEMBER ID:'));
      const own = lines.slice(from, lines.findIndex((l) => l.startsWith('MEMBERSHIP:')));
      return { own, id: own.join('').replace(/^MEMBER ID: ?/, '') };
    };
    const dashed = idLines('BNB-SALEM-2026-MEMBER-000012345-EVENING');
    expect(dashed.id).toBe('BNB-SALEM-2026-MEMBER-000012345-EVENING');
    expect(dashed.own.length).toBeGreaterThan(1);
    for (const line of dashed.own.slice(0, -1)) expect(line, line).toMatch(/[-:]$/);
    // No separator at all: it still wraps (between characters) and nothing is lost.
    const digits = '1234567890'.repeat(4);
    expect(idLines(digits).id).toBe(digits);
  });

  it('keeps the 80 mm receipt on one page however long it is', () => {
    const items = Array.from({ length: 50 }, (_, i) => item(i + 1, `Item ${i}`));
    const pages = layoutReceipt(receipt({ items }), 'thermal');
    expect(pages).toHaveLength(1);
    expect(pages[0].height).toBeLessThan(14_400); // the PDF page-size limit
    expectClean(pages);
  });

  it('prints the reference receipt lines in order', () => {
    const lines = texts(layoutReceipt(receipt(), 'thermal')[0]).map((t) => t.text);
    const order = [
      '— BAR N BOX —',
      '506, Cyclekaravattam, Meyyanur,',
      'Salem, Tamil Nadu - 636004.',
      '(+91) 96457 84580',
      'DATE: 15/12/2026',
      'TIME: 06:45:00 PM',
      'MEMBER: Asha Menon',
      'MEMBER ID: BNB-0142',
      'MEMBERSHIP: Monthly',
      'MONTHLY MEMBERSHIP',
      '₹1500',
      'Subtotal',
      'Discount',
      '-₹0.00',
      'TOTAL',
      '₹1500.00',
      'PAYMENT',
      'CASH',
      '₹2000.00',
      'CHANGE',
      '₹500.00',
      'MEMBERSHIP VALID THRU: 14/01/2027',
      'KEEP PUSHING YOUR LIMITS!',
      'www.barnbox.com',
    ];
    let at = -1;
    for (const line of order) {
      const next = lines.indexOf(line, at + 1);
      expect(next, `${line} after ${lines[at]}`).toBeGreaterThan(at);
      at = next;
    }
    // Not printed, as on the reference receipt: it stays in the database, file name and Sheet.
    expect(lines.filter((l) => l.includes('BNB/26-27/00042'))).toEqual([]);
  });

  it('prints "Customer: -" for product-only receipts without customer details', () => {
    for (const memberName of ['Walk-in', '-', '']) {
      const lines = texts(
        layoutReceipt(receipt({ memberName, memberCode: null, membershipType: null }), 'thermal')[0],
      ).map((t) => t.text);
      expect(lines).toContain('Customer: -');
      expect(lines.some((l) => l.includes('Walk-in'))).toBe(false);
    }
  });

  it('draws the reference receipt: dividers, the solid line over a bold TOTAL, item quantities', () => {
    const page = layoutReceipt(
      receipt({
        items: [item(1, 'Annual membership', '20000', 1), item(2, 'Personal training', '10000', 2)],
      }),
      'thermal',
    )[0];
    const lines = texts(page);
    // Item prices in whole rupees, as on the reference; a long line wraps instead of being cut with "...".
    const text = lines.map((t) => t.text).join(' ');
    expect(text).toContain('ANNUAL MEMBERSHIP ₹20000 ');
    expect(text).toContain('2 x PERSONAL TRAINING @ ₹10000 ₹20000 ');
    expect(lines.filter((t) => t.bold).map((t) => t.text)).toEqual(['— BAR N BOX —', 'TOTAL', '₹1500.00']);
    const rules = page.prims.filter((p): p is Extract<Prim, { t: 'rule' }> => p.t === 'rule');
    // Under the header, the date, the member and the items; then one solid line, over TOTAL.
    expect(rules.map((p) => p.dashed)).toEqual([true, true, true, true, false]);
    const total = lines.find((t) => t.text === 'TOTAL')!;
    expect(rules[4].y).toBeLessThan(total.y);
    expect(lines.find((t) => t.text === 'Discount')!.y).toBeLessThan(rules[4].y);
    expect(page.width).toBeCloseTo(226.77, 1); // 80 mm
    expect(Math.min(...lines.map((t) => t.x))).toBeCloseTo(5.5 * (72 / 25.4), 1); // 5.5 mm margin
  });

  it('gives Tamil and Malayalam lines their typed text, so they copy correctly', async () => {
    const r = receipt({ memberName: 'அருண் குமார்', membershipType: 'പ്രതിമാസം' });
    const pdf = await renderReceiptPdf(r, 'thermal');
    const content = [...pdf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
      .map((m) => {
        try {
          return inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
        } catch {
          return '';
        }
      })
      .join('');
    // How pdfkit writes a text string: UTF-16BE with a byte-order mark, with ( ) \ escaped.
    const pdfString = (t: string) => {
      const b = Buffer.from(`\ufeff${t}`, 'utf16le').swap16();
      const esc: Record<string, string> = { '\n': 'n', '\r': 'r', '\t': 't', '\b': 'b', '\f': 'f' };
      return b.toString('latin1').replace(/[()\\\n\r\t\b\f]/g, (c) => `\\${esc[c] ?? c}`);
    };
    // Only those two lines: Latin text already copies correctly without it.
    expect(content.match(/\/Span <<\n\/ActualText \(/g)?.length).toBe(2);
    expect(content).toContain(`/ActualText (${pdfString('MEMBER: அருண் குமார்')})`);
    expect(content).toContain(`/ActualText (${pdfString('MEMBERSHIP: പ്രതിമാസം')})`);
    expect(content).not.toContain(`/ActualText (${pdfString('MEMBER ID: BNB-0142')})`);
  });

  it('renders a valid PDF with the fonts embedded', async () => {
    const pdf = await renderReceiptPdf(
      receipt({ memberName: 'அருண் குமார் ₹' }),
      'thermal',
    );
    const text = pdf.toString('latin1');
    expect(text.startsWith('%PDF-')).toBe(true);
    expect(text).toContain('/FontFile2'); // embedded TrueType, not a built-in font
    expect(text).not.toContain('/Helvetica');
  });

  it('prints card and UPI payment details, and hides payment rows when showPaymentDetails is false', () => {
    const cardLines = texts(
      layoutReceipt(
        receipt({
          paymentMethod: 'CARD',
          cardType: 'VISA',
          cardLastFour: '4242',
          showPaymentDetails: true,
        }),
        'thermal',
      )[0],
    ).map((t) => t.text);
    expect(cardLines).toContain('PAYMENT');
    expect(cardLines).toContain('CARD');
    expect(cardLines).toContain('CARD TYPE');
    expect(cardLines).toContain('VISA');
    expect(cardLines).toContain('**** 4242');

    const upiLines = texts(
      layoutReceipt(
        receipt({
          paymentMethod: 'UPI',
          upiId: 'name@okaxis',
          showPaymentDetails: true,
        }),
        'thermal',
      )[0],
    ).map((t) => t.text);
    expect(upiLines).toContain('UPI');
    expect(upiLines).toContain('UPI ID');
    expect(upiLines).toContain('name@okaxis');

    const hiddenLines = texts(
      layoutReceipt(
        receipt({
          paymentMethod: 'CARD',
          cardType: 'AMEX',
          cardLastFour: '1004',
          showPaymentDetails: false,
        }),
        'thermal',
      )[0],
    ).map((t) => t.text);
    expect(hiddenLines).not.toContain('PAYMENT');
    expect(hiddenLines).not.toContain('**** 1004');
    expect(hiddenLines).toContain('TOTAL');
  });

  it('prints Personal Training session, duration, rate, and total breakdown cleanly', () => {
    const pages = layoutReceipt(
      receipt({
        items: [
          {
            ...item(1, 'Personal Training', '6500', 1),
            ptSections: 10,
            ptDurationMonths: 2,
            ptRatePerSection: D('650'),
          },
        ],
        subtotal: D('6500'),
        taxableAmount: D('6500'),
        total: D('6500'),
      }),
      'thermal',
    );
    expect(pages).toHaveLength(1);
    expectClean(pages);
    const lines = texts(pages[0]).map((t) => t.text);
    expect(lines).toContain('PERSONAL TRAINING');
    expect(lines.some((l) => l.startsWith('PT Staff:'))).toBe(false);
    expect(lines).toContain('Sessions: 10');
    expect(lines).toContain('Duration: 2 Months');
    expect(lines).toContain('Rate per Session: ₹650');
    expect(lines).toContain('Total: ₹6,500');
  });

  it('prints PT Staff snapshot cleanly on thermal and A4 receipts including long names', async () => {
    const ptWithStaff = receipt({
      memberName: 'Walk-in Customer',
      memberCode: null,
      membershipType: 'Personal Training',
      membershipEnd: null,
      items: [
        {
          ...item(1, 'Personal Training', '8000', 1),
          ptSections: 10,
          ptDurationMonths: 3,
          ptRatePerSection: D('800'),
          ptStaffName: 'Rahul',
        },
      ],
      subtotal: D('8000'),
      taxableAmount: D('8000'),
      total: D('8000'),
      amountReceived: D('8000'),
      changeDue: D('0'),
    });
    const thermalPages = layoutReceipt(ptWithStaff, 'thermal');
    expect(thermalPages).toHaveLength(1);
    expectClean(thermalPages);
    const lines = texts(thermalPages[0]).map((t) => t.text);
    expect(lines).toContain('PT Staff: Rahul');
    expect(lines).toContain('Sessions: 10');
    expect(lines).toContain('Duration: 3 Months');
    expect(lines).toContain('Rate per Session: ₹800');
    expect(lines).toContain('Total: ₹8,000');

    const longNameReceipt = receipt({
      paperWidthMm: 80,
      items: [
        {
          ...item(1, 'Personal Training', '8000', 1),
          ptSections: 10,
          ptDurationMonths: 3,
          ptRatePerSection: D('800'),
          ptStaffName: 'Subramaniam Venkataraghavan Krishnamurthy Senior PT',
        },
      ],
      subtotal: D('8000'),
      taxableAmount: D('8000'),
      total: D('8000'),
    });
    const longThermal = layoutReceipt(longNameReceipt, 'thermal');
    expect(longThermal).toHaveLength(1);
    expectClean(longThermal);
    const longA4 = layoutReceipt(longNameReceipt, 'a4');
    expectClean(longA4);
    const pdf = await renderReceiptPdf(ptWithStaff, 'thermal');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('prints Walk-in Customer without member ID or membership expiry for PT-only receipts', () => {
    const pages = layoutReceipt(
      receipt({
        memberName: 'Walk-in Customer',
        memberCode: null,
        membershipType: 'Personal Training',
        membershipEnd: null,
        items: [
          {
            ...item(1, 'Personal Training', '1500', 1),
            ptSections: 5,
            ptDurationMonths: 3,
            ptRatePerSection: D('300'),
          },
        ],
        subtotal: D('1500'),
        taxableAmount: D('1500'),
        total: D('1500'),
        amountReceived: D('1500'),
        changeDue: D('0'),
      }),
      'thermal',
    );
    expect(pages).toHaveLength(1);
    expectClean(pages);
    const lines = texts(pages[0]).map((t) => t.text);
    expect(lines).toContain('Customer: Walk-in Customer');
    expect(lines.some((l) => l.startsWith('MEMBER ID:'))).toBe(false);
    expect(lines.some((l) => l.includes('MEMBERSHIP VALID THRU'))).toBe(false);
    expect(lines).toContain('Sessions: 5');
    expect(lines).toContain('Duration: 3 Months');
    expect(lines).toContain('Rate per Session: ₹300');
    expect(lines).toContain('Total: ₹1,500');
  });

  it('defaults omitted paper width to 100 mm and lays out 80 mm, 100 mm, and 120 mm cleanly', async () => {
    const mm = 72 / 25.4;
    const defaulted = layoutReceipt(receipt({ paperWidthMm: undefined }), 'thermal');
    expect(defaulted).toHaveLength(1);
    expect(defaulted[0].width).toBeCloseTo(100 * mm, 1);
    expectClean(defaulted);

    for (const widthMm of [80, 100, 120] as const) {
      const r = receipt({
        paperWidthMm: widthMm,
        memberName: 'Venkataraghavan Subramaniam Ramachandran',
        items: [item(1, 'Half Yearly Personal Training Combo Plan', '14000', 2)],
      });
      const thermalPages = layoutReceipt(r, 'thermal');
      expect(thermalPages).toHaveLength(1);
      expect(thermalPages[0].width).toBeCloseTo(widthMm * mm, 1);
      expectClean(thermalPages);

      const a4Pages = layoutReceipt(r, 'a4');
      expect(a4Pages[0].width).toBeCloseTo(595.28, 1);
      expectClean(a4Pages);

      const pdf = await renderReceiptPdf(r, 'thermal');
      const box = pdf
        .toString('latin1')
        .match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/)!
        .slice(1)
        .map(Number);
      expect(box[0]).toBeCloseTo(widthMm * mm, 1);
    }
  });
});

describe('receipt fonts', () => {
  it('draws the rupee sign, Latin accents, Tamil and Malayalam with a real glyph', () => {
    expect(unsupportedCharacters('₹ José Müller அருண் അരുൺ — 0-9')).toEqual([]);
  });

  it('reports characters no font can draw', () => {
    expect(unsupportedCharacters('Ravi 💪 健')).toEqual(['💪', '健']);
  });

  it('accepts receipt text, and refuses blank, control and bidi-override characters', () => {
    expect(receiptTextProblem('அருண் / അരുൺ / José ₹')).toBeUndefined();
    expect(receiptTextProblem('ന്\u200dX')).toBeUndefined(); // ZWJ: Malayalam chillu
    expect(receiptTextProblem('  ')).toBe('must not be blank');
    expect(receiptTextProblem('Arun\u0000Kumar')).toContain('U+0000');
    expect(receiptTextProblem('Arun\u202eKumar')).toContain('U+202E');
    expect(receiptTextProblem('Line 1\nLine 2')).toContain('U+000A');
    expect(receiptTextProblem('Line 1\nLine 2', true)).toBeUndefined();
    expect(receiptTextProblem('Ravi 💪')).toContain('cannot print: 💪');
  });

  it('keeps Indic vowel signs and joiners with their letter', () => {
    const runs = fontRuns('Arun அருண்');
    expect(runs.at(-1)!.text).toBe('அருண்');
    expect(runs.at(-1)!.font.key).toBe('noto-sans-tamil');
  });

  it('rejects cleanly when rendering a corrupt image buffer without hanging', async () => {
    await expect(
      renderReceiptPdf(receipt(), 'thermal', Buffer.from('not-a-valid-image')),
    ).rejects.toThrow();
  });
});
