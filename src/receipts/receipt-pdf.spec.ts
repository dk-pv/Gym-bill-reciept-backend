import { Decimal } from '../common/money.js';
import { fontRuns, unsupportedCharacters } from './receipt-fonts.js';
import { layoutReceipt, renderReceiptPdf, type Page } from './receipt-pdf.js';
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
      const holding = pages.filter((p) =>
        texts(p).some((t) => t.text === `${it.quantity} x ₹1,499.50`),
      );
      expect(holding.length).toBeGreaterThan(0);
      // The item's name, amount and quantity line are on one page.
      const page = pages.find((p) =>
        texts(p).some((t) => t.text.startsWith(`Line item number ${it.lineNo} `)),
      )!;
      expect(texts(page).some((t) => t.text === '₹4,498.50')).toBe(true);
    }
    expect(texts(pages[1])[0].text).toBe('BNB/26-27/00042 (continued)');
    expect(texts(pages.at(-1)!).some((t) => t.text === 'TOTAL')).toBe(true);
  });

  it('never splits the totals or the payment rows across A4 pages', () => {
    const together = (pages: Page[], labels: string[]) =>
      new Set(labels.map((l) => pages.findIndex((p) => texts(p).some((t) => t.text === l)))).size === 1;
    // Every length from 1 to 50 items, so some page break falls inside each group if it can.
    for (let n = 1; n <= 50; n++) {
      const items = Array.from({ length: n }, (_, i) => item(i + 1, `Item ${i + 1}`));
      const pages = layoutReceipt(receipt({ items }), 'a4');
      expect(together(pages, ['SUBTOTAL', 'DISCOUNT', 'TOTAL']), `${n} items: totals split`).toBe(true);
      expect(together(pages, ['PAYMENT', 'CASH', 'CHANGE']), `${n} items: payment split`).toBe(true);
    }
  }, 30_000); // 50 layouts with font shaping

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
      'BAR N BOX',
      '506, Cyclekaravattam, Meyyanur,',
      'Salem, Tamil Nadu - 636004.',
      '(+91) 96457 84580',
      'RECEIPT NO',
      'DATE',
      '15/12/2026',
      'TIME',
      '06:45 PM',
      'MEMBER',
      'MEMBER ID',
      'MEMBERSHIP',
      'Monthly membership',
      'SUBTOTAL',
      'DISCOUNT',
      '-₹0.00',
      'TOTAL',
      'PAYMENT',
      'CASH',
      'CHANGE',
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
});

describe('receipt fonts', () => {
  it('draws the rupee sign, Latin accents, Tamil and Malayalam with a real glyph', () => {
    expect(unsupportedCharacters('₹ José Müller அருண் അരുൺ — 0-9')).toEqual([]);
  });

  it('reports characters no font can draw', () => {
    expect(unsupportedCharacters('Ravi 💪 健')).toEqual(['💪', '健']);
  });

  it('keeps Indic vowel signs and joiners with their letter', () => {
    const runs = fontRuns('Arun அருண்');
    expect(runs.at(-1)!.text).toBe('அருண்');
    expect(runs.at(-1)!.font.key).toBe('noto-sans-tamil');
  });
});
