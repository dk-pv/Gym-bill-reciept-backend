import PDFDocument from 'pdfkit';
import type { Decimal } from '../common/money.js';
import type { Issuer, ReceiptDetail } from './receipts.service.js';
import { fontRuns, RECEIPT_FONTS } from './receipt-fonts.js';

export type PdfFormat = 'a4' | 'thermal';

export interface ReceiptPdfImages {
  logo?: Buffer;
  headerImage?: Buffer;
  receiptAsset?: Buffer;
}

const normalizeImages = (
  input?: Buffer | ReceiptPdfImages,
): ReceiptPdfImages =>
  Buffer.isBuffer(input) ? { logo: input } : (input ?? {});

/**
 * The one BAR N BOX receipt design, as a PDF. The browser preview draws the same lines in
 * the same order (gym-billing-system/components/bnb-receipt.tsx): change both together.
 *
 * 80 mm (thermal) is the primary format: one page as long as the receipt. A4 draws the same
 * receipt 1.5x larger, centred, continuing on further pages between whole rows.
 */
const MM = 72 / 25.4;
const A4 = { width: 595.28, height: 841.89, margin: 15 * MM };
/**
 * Measured from the client's reference receipt image (80 mm across): the paper colour (its
 * most common pixel), 5.5 mm margins, body text 8.4 pt in Noto Sans (the width of its longest
 * lines), the title 1.33x the body, and the spacing around dividers. Ink: a warm near-black
 * (the cores of its bold strokes).
 */
export const PAPER = '#D8CCB4';
export const INK = '#1E1A15';

export type SupportedPaperWidth = 80 | 100 | 120;

interface PaperLayoutSpec {
  widthMm: SupportedPaperWidth;
  widthPt: number;
  paddingPt: number;
  baseSizePt: number;
  lineHeight: number;
  logoMaxHeightPt: number;
  a4Scale: number;
}

const PAPER_SPECS: Record<SupportedPaperWidth, PaperLayoutSpec> = {
  80: {
    widthMm: 80,
    widthPt: 80 * MM,
    paddingPt: 5.5 * MM,
    baseSizePt: 8.4,
    lineHeight: 1.6,
    logoMaxHeightPt: 18 * MM,
    a4Scale: 1.5,
  },
  100: {
    widthMm: 100,
    widthPt: 100 * MM,
    paddingPt: 6.5 * MM,
    baseSizePt: 9.0,
    lineHeight: 1.58,
    logoMaxHeightPt: 21 * MM,
    a4Scale: 1.35,
  },
  120: {
    widthMm: 120,
    widthPt: 120 * MM,
    paddingPt: 7.5 * MM,
    baseSizePt: 9.6,
    lineHeight: 1.55,
    logoMaxHeightPt: 24 * MM,
    a4Scale: 1.25,
  },
};

export const DEFAULT_LOGO_SIZE_PERCENT = 100;
export const MIN_LOGO_SIZE_PERCENT = 50;
export const MAX_LOGO_SIZE_PERCENT = 180;

/** Clamps an optional logo size percentage safely while keeping 100% as the default. */
export function resolveLogoSizePercent(value?: number | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_LOGO_SIZE_PERCENT;
  }
  return Math.min(
    MAX_LOGO_SIZE_PERCENT,
    Math.max(MIN_LOGO_SIZE_PERCENT, Math.round(value)),
  );
}

const normalizeBrandLabel = (value: string) =>
  value
    .replace(/^[\s—–-]+|[\s—–-]+$/g, '')
    .trim()
    .toLowerCase();

export function resolvePaperSpec(widthMm?: number | null): PaperLayoutSpec {
  if (widthMm === 80 || widthMm === 100 || widthMm === 120) {
    return PAPER_SPECS[widthMm];
  }
  return PAPER_SPECS[100];
}

const TITLE = 1.33; // title size, in body sizes
/** Block heights, in body sizes: a dashed divider, the solid line over TOTAL, a blank gap. */
const RULE_H = 2.4;
const SOLID_H = 0.7;
const GAP_H = 1.1;
const ITEM_GAP = 0.35;
/** Mixcase and these Noto files have one weight: bold is drawn by stroking the outlines. */
const BOLD_STROKE = 1 / 28; // of the font size; the preview uses the same (-webkit-text-stroke)

// As on the reference receipt: ₹40350.00, without thousands separators.
const INR = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  useGrouping: false,
});
const IST_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const IST_TIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

export const money = (d: Decimal) => `₹${INR.format(Number(d.toFixed(2)))}`;
/** Item prices as on the reference receipt: ₹20000 and ₹350, with paise only when there are some. */
export const itemMoney = (d: Decimal) => (d.isInteger() ? `₹${d.toFixed(0)}` : money(d));
const PT_INR_INT = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const PT_INR_DEC = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const ptMoney = (d: Decimal) =>
  d.isInteger()
    ? `₹${PT_INR_INT.format(Number(d.toFixed(0)))}`
    : `₹${PT_INR_DEC.format(Number(d.toFixed(2)))}`;
/** A calendar date column (stored as UTC midnight) as DD/MM/YYYY. */
const day = (d: Date) =>
  d.toISOString().slice(0, 10).split('-').reverse().join('/');
const PAYMENT_LABEL = {
  CASH: 'CASH',
  UPI: 'UPI',
  CARD: 'CARD',
  BANK_TRANSFER: 'BANK TRANSFER',
};
const CARD_LABEL = {
  VISA: 'VISA',
  MASTERCARD: 'MASTERCARD',
  RUPAY: 'RUPAY',
  AMEX: 'AMERICAN EXPRESS',
  OTHER: 'OTHER',
};

/** Throws if pdfkit cannot draw the image, so a bad logo upload never breaks a receipt. */
export function assertDrawableImage(data: Buffer) {
  new PDFDocument({ size: [10, 10] }).image(data, 0, 0, { width: 10 });
}

// ---------------------------------------------------------------------------------------
// Layout: measured primitives, positioned before anything is drawn.

export type Prim =
  | { t: 'text'; text: string; x: number; y: number; size: number; width: number; bold?: boolean }
  | { t: 'rule'; x1: number; x2: number; y: number; dashed: boolean }
  | { t: 'image'; data: Buffer; x: number; y: number; w: number; h: number };

/** Primitives with y relative to the block top. A block is never split across pages. */
interface Block {
  height: number;
  prims: Prim[];
}

export interface Page {
  width: number;
  height: number;
  /** The receipt paper on this page. */
  paper: { x: number; y: number; w: number; h: number };
  prims: Prim[];
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** Where a word too long for its line may break (components/bnb-receipt.tsx uses the same). */
const BREAK_AFTER = /(?<=[-/_])/;
/** Fonts whose text is shaped (glyphs reordered and merged); see renderReceiptPdf. */
const SHAPED_SCRIPTS = new Set(['noto-sans-tamil', 'noto-sans-malayalam']);
/**
 * The baseline within a line, in font sizes, where a browser puts it: half the leading, then
 * the first font's ascent. Keeps the PDF's lines where the preview's are.
 */
const ASCENT_HALF = (() => {
  const f = RECEIPT_FONTS[0].font;
  return (f.ascent + f.descent) / 2 / f.unitsPerEm;
})();

function layoutKit(
  doc: PDFKit.PDFDocument,
  spec: PaperLayoutSpec,
  scale: number,
) {
  const inner = (spec.widthPt - 2 * spec.paddingPt) * scale;
  const base = spec.baseSizePt * scale;
  const lineH = spec.lineHeight;
  const baseline = lineH / 2 + ASCENT_HALF;

  const measure = (text: string, size: number) =>
    fontRuns(text).reduce(
      (w, r) => w + doc.font(r.font.key).fontSize(size).widthOfString(r.text),
      0,
    );

  /**
   * Greedy word wrap at spaces. A word longer than the line (a long member ID) breaks after
   * - / or _ (the same places the browser preview may break), and between characters only
   * when a part is still too long.
   */
  const wrap = (text: string, width: number, size: number) => {
    const lines: string[] = [];
    let line = '';
    const fits = (s: string) => measure(s.trimEnd(), size) <= width;
    const push = () => {
      lines.push(line.trimEnd());
      line = '';
    };
    const add = (parts: string[], fallback: (part: string) => void) => {
      for (const part of parts) {
        if (fits(line + part)) {
          line += part;
          continue;
        }
        if (line) push();
        if (fits(part)) line = part;
        else fallback(part);
      }
    };
    add(text.split(/(?<= )/), (word) =>
      add(word.split(BREAK_AFTER), (part) => {
        for (const { segment } of graphemes.segment(part)) {
          if (line && !fits(line + segment)) push();
          line += segment;
        }
      }),
    );
    push();
    return lines;
  };

  const textLine = (
    text: string,
    x: number,
    width: number,
    top: number,
    size: number,
    align: 'left' | 'right' | 'center',
    bold: boolean,
  ): Prim => {
    const w = measure(text, size);
    const left =
      align === 'left' ? x : align === 'right' ? x + width - w : x + (width - w) / 2;
    return { t: 'text', text, x: left, y: top + size * baseline, size, width: w, bold };
  };

  const line = (heightRel: number, dashed: boolean): Block => {
    const h = base * heightRel;
    return { height: h, prims: [{ t: 'rule', x1: 0, x2: inner, y: h / 2, dashed }] };
  };

  const kit = {
    /** Wrapped text across the receipt width. */
    text(text: string, align: 'left' | 'center' = 'center', rel = 1, bold = false): Block {
      const size = base * rel;
      const lines = wrap(text, inner, size);
      return {
        height: lines.length * size * lineH,
        prims: lines.map((l, i) =>
          textLine(l, 0, inner, i * size * lineH, size, align, bold),
        ),
      };
    },
    /**
     * Label on the left, value on the right. When they do not fit on one line, the side
     * that is naturally narrower keeps its width (up to half) and the other side wraps,
     * so the two columns can never overlap.
     */
    row(left: string, right: string, bold = false): Block {
      const size = base;
      const gap = size;
      const lw = measure(left, size);
      const rw = measure(right, size);
      let leftW = lw;
      let rightW = rw;
      if (lw + gap + rw > inner) {
        if (lw <= rw) {
          leftW = Math.min(lw, inner / 2);
          rightW = inner - gap - leftW;
        } else {
          rightW = Math.min(rw, inner / 2);
          leftW = inner - gap - rightW;
        }
      }
      const ls = wrap(left, leftW, size);
      const rs = wrap(right, rightW, size);
      const lh = size * lineH;
      return {
        height: Math.max(ls.length, rs.length) * lh,
        prims: [
          ...ls.map((l, i) => textLine(l, 0, leftW, i * lh, size, 'left', bold)),
          ...rs.map((l, i) =>
            textLine(l, inner - rightW, rightW, i * lh, size, 'right', bold),
          ),
        ],
      };
    },
    /** The dashed divider between sections. */
    rule: () => line(RULE_H, true),
    /** The thin solid line over TOTAL. */
    solid: () => line(SOLID_H, false),
    /** Blank space; like a divider, never at the top or foot of an A4 page. */
    gap: (rel = GAP_H): Block => ({ height: base * rel, prims: [] }),
    image(data: Buffer, logoSizePercent?: number | null): Block {
      const img = doc.openImage(data);
      const sizeFactor = resolveLogoSizePercent(logoSizePercent) / 100;
      const boxW = Math.min(inner, inner * 0.6 * sizeFactor);
      const boxH = spec.logoMaxHeightPt * scale * sizeFactor;
      const k = Math.min(boxW / img.width, boxH / img.height);
      const [w, h] = [img.width * k, img.height * k];
      return {
        height: h + base * 0.6,
        prims: [{ t: 'image', data, x: (inner - w) / 2, y: 0, w, h }],
      };
    },
    /** Blocks kept together, e.g. the totals. */
    stack(blocks: Block[]): Block {
      let y = 0;
      const prims: Prim[] = [];
      for (const b of blocks) {
        prims.push(...b.prims.map((p) => shift(p, 0, y)));
        y += b.height;
      }
      return { height: y, prims };
    },
  };
  return kit;
}

const shift = (p: Prim, dx: number, dy: number): Prim =>
  p.t === 'rule'
    ? { ...p, x1: p.x1 + dx, x2: p.x2 + dx, y: p.y + dy }
    : { ...p, x: p.x + dx, y: p.y + dy };

/** An item as on the reference receipt: "2 x PERSONAL TRAINING @ ₹10000", or the name alone. */
const itemLabel = (name: string, quantity: number, unitPrice: string) =>
  quantity > 1 ? `${quantity} x ${name.toUpperCase()} @ ${unitPrice}` : name.toUpperCase();

/** The receipt's content, top to bottom, in the order of the reference receipt. */
function receiptBlocks(
  r: ReceiptDetail,
  k: ReturnType<typeof layoutKit>,
  images: ReceiptPdfImages,
): Block[] {
  const issuer = r.issuer as unknown as Issuer;
  const lines = (text: string | null | undefined, rel = 1) =>
    (text ?? '')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => k.text(l, 'center', rel));
  const b: Block[] = [];

  const hasLogo = Boolean(images.logo && issuer.showLogo !== false);
  if (hasLogo && images.logo) {
    b.push(k.image(images.logo, issuer.logoSizePercent));
  }
  if (images.headerImage) b.push(k.image(images.headerImage));
  const trimmedHeading = issuer.receiptHeading?.trim() ?? '';
  const trimmedBusiness = issuer.businessName.trim();
  const headingMatchesBrand =
    !trimmedHeading ||
    normalizeBrandLabel(trimmedHeading) === normalizeBrandLabel(trimmedBusiness);
  if (!hasLogo) {
    b.push(k.text(`— ${trimmedHeading || trimmedBusiness} —`, 'center', TITLE, true));
    if (trimmedHeading && !headingMatchesBrand) {
      b.push(k.text(trimmedBusiness, 'center', 1));
    }
  } else if (trimmedHeading && !headingMatchesBrand) {
    // Logo is the primary brand identity; omit duplicate business-name heading and subline.
    b.push(k.text(`— ${trimmedHeading} —`, 'center', TITLE, true));
  }
  b.push(...lines(issuer.address));
  const locationLine = [
    [issuer.city, issuer.state].filter(Boolean).join(', '),
    issuer.pinCode,
  ]
    .filter(Boolean)
    .join(' - ');
  if (locationLine) b.push(k.text(locationLine, 'center', 1));
  b.push(...lines(issuer.phone));
  if (issuer.email) b.push(k.text(issuer.email, 'center', 1));
  if (issuer.headerText) b.push(...lines(issuer.headerText, 0.95));
  if (r.gstApplied) {
    b.push(k.text(`${issuer.gstLegalName} | GSTIN ${issuer.gstin}`));
    b.push(k.text('TAX INVOICE', 'center', 1.2));
  }
  if (r.status === 'VOID') {
    b.push(k.text(`*** VOID *** ${r.voidReason ?? ''}`, 'center', 1.2));
  }
  b.push(k.rule());
  // As on the reference receipt, the receipt number is not printed (it is in the database,
  // the PDF's file name and the Google Sheet). Printing it needs the client's approval.
  b.push(
    k.row(
      `DATE: ${IST_DATE.format(r.issuedAt)}`,
      `TIME: ${IST_TIME.format(r.issuedAt).toUpperCase()}`,
    ),
  );
  b.push(k.rule());
  const blankCustomer =
    !r.memberName?.trim() || r.memberName === '-' || r.memberName === 'Walk-in';
  const walkInCustomer = r.memberName?.trim() === 'Walk-in Customer';
  b.push(
    k.text(
      blankCustomer
        ? 'Customer: -'
        : walkInCustomer
          ? 'Customer: Walk-in Customer'
          : `MEMBER: ${r.memberName}`,
      'left',
    ),
  );
  if (!walkInCustomer) {
    b.push(k.text(`MEMBER ID: ${r.memberCode ?? '-'}`, 'left'));
  }
  b.push(k.text(`MEMBERSHIP: ${r.membershipType ?? '-'}`, 'left'));
  b.push(k.rule());
  for (const [i, item] of r.items.entries()) {
    if (i) b.push(k.gap(ITEM_GAP));
    const row = k.row(
      itemLabel(item.name, item.quantity, itemMoney(item.unitPrice)),
      itemMoney(item.amount),
    );
    const sublines: Block[] = [];
    if (item.ptSections && item.ptDurationMonths && item.ptRatePerSection) {
      if (item.ptStaffName) {
        sublines.push(k.text(`PT Staff: ${item.ptStaffName}`, 'left', 0.9));
      }
      sublines.push(
        k.text(`Sessions: ${item.ptSections}`, 'left', 0.9),
        k.text(
          `Duration: ${item.ptDurationMonths} ${item.ptDurationMonths === 1 ? 'Month' : 'Months'}`,
          'left',
          0.9,
        ),
        k.text(
          `Rate per Session: ${ptMoney(item.ptRatePerSection)}`,
          'left',
          0.9,
        ),
        k.text(`Total: ${ptMoney(item.amount)}`, 'left', 0.9),
      );
    }
    if (r.gstApplied) {
      sublines.push(k.text(`GST ${item.gstRate.toString()}%`, 'left', 0.9));
    }
    b.push(sublines.length ? k.stack([row, ...sublines]) : row);
  }
  b.push(k.rule());
  // The totals and the payment rows are each kept on one A4 page.
  b.push(
    k.stack([
      k.row('Subtotal', money(r.subtotal)),
      k.row('Discount', `-${money(r.discount)}`),
      ...(r.gstApplied
        ? [
            k.row('Taxable value', money(r.taxableAmount)),
            k.row('CGST', money(r.cgstAmount)),
            k.row('SGST', money(r.sgstAmount)),
          ]
        : []),
      k.solid(),
      k.row('TOTAL', money(r.total), true),
    ]),
  );
  if (r.showPaymentDetails !== false) {
    b.push(k.gap());
    const paymentRows: Block[] = [
      k.row('PAYMENT', PAYMENT_LABEL[r.paymentMethod]),
    ];
    if (r.paymentMethod === 'CASH') {
      paymentRows.push(
        k.row('CASH', money(r.amountReceived)),
        k.row('CHANGE', money(r.changeDue)),
      );
    } else if (r.paymentMethod === 'CARD') {
      if (r.cardType) paymentRows.push(k.row('CARD TYPE', CARD_LABEL[r.cardType]));
      if (r.cardLastFour) paymentRows.push(k.row('CARD', `**** ${r.cardLastFour}`));
      if (!r.cardType && !r.cardLastFour) {
        paymentRows.push(k.row('AMOUNT PAID', money(r.amountReceived)));
      }
    } else if (r.paymentMethod === 'UPI') {
      paymentRows.push(
        r.upiId
          ? k.row('UPI ID', r.upiId)
          : k.row('AMOUNT PAID', money(r.amountReceived)),
      );
    } else {
      paymentRows.push(k.row('AMOUNT PAID', money(r.amountReceived)));
    }
    b.push(k.stack(paymentRows));
  }
  const isPtOnlyReceipt =
    r.items.length > 0 &&
    r.items.every((item) =>
      Boolean(item.ptSections && item.ptDurationMonths && item.ptRatePerSection),
    ) &&
    !r.membershipStart &&
    !r.membershipEnd;
  if (!isPtOnlyReceipt) {
    b.push(k.gap());
    const validityLabel = issuer.validityLabel?.trim() || 'MEMBERSHIP VALID THRU';
    const membershipLines: Block[] = [];
    if (r.membershipStart) {
      membershipLines.push(k.text(`MEMBERSHIP START: ${day(r.membershipStart)}`));
    }
    membershipLines.push(
      k.text(
        `${validityLabel}: ${r.membershipEnd ? day(r.membershipEnd) : '-'}`,
      ),
    );
    b.push(
      membershipLines.length > 1 ? k.stack(membershipLines) : membershipLines[0],
    );
  }
  b.push(k.gap());
  if (r.reissuedFrom) {
    b.push(k.text(`Replaces ${r.reissuedFrom.receiptNumber}`, 'center', 0.9));
  }
  if (r.notes) b.push(k.text(`Note: ${r.notes}`, 'left', 0.9));
  if (issuer.thankYouMessage) {
    b.push(...lines(issuer.thankYouMessage, 0.95));
  }
  b.push(k.stack(lines(issuer.receiptFooter)));
  if (images.receiptAsset) {
    b.push(k.gap(ITEM_GAP));
    b.push(k.image(images.receiptAsset));
  }
  return b;
}

function newDocument(title: string) {
  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: title } });
  for (const f of RECEIPT_FONTS) doc.registerFont(f.key, f.data);
  return doc;
}

/** Positions every line of the receipt on pages. Pure layout: nothing is drawn. */
export function layoutReceipt(
  r: ReceiptDetail,
  format: PdfFormat,
  logoOrImages?: Buffer | ReceiptPdfImages,
  doc = newDocument(''),
): Page[] {
  const spec = resolvePaperSpec(r.paperWidthMm);
  const scale = format === 'a4' ? spec.a4Scale : 1;
  const k = layoutKit(doc, spec, scale);
  const blocks = receiptBlocks(r, k, normalizeImages(logoOrImages));
  const pad = spec.paddingPt * scale;

  if (format === 'thermal') {
    const height = blocks.reduce((h, b) => h + b.height, 0) + 2 * pad;
    const prims: Prim[] = [];
    let y = pad;
    for (const b of blocks) {
      prims.push(...b.prims.map((p) => shift(p, pad, y)));
      y += b.height;
    }
    return [
      {
        width: spec.widthPt,
        height,
        paper: { x: 0, y: 0, w: spec.widthPt, h: height },
        prims,
      },
    ];
  }

  // A4: whole rows only; a continuation line heads every further page.
  const paperW = spec.widthPt * scale;
  const x0 = (A4.width - paperW) / 2;
  const top = A4.margin;
  const bottom = A4.height - A4.margin - pad;
  const pages: Page[] = [];
  let page: Page | undefined;
  let y = 0;
  /** Dividers and gaps: never at the top or the foot of a page. */
  const isSpacer = (b: Block) => b.prims.every((p) => p.t === 'rule');
  /** The divider or gap just placed, if the last block was one. */
  let lastSpacer: { from: number; y: number } | undefined;
  const place = (b: Block) => {
    lastSpacer = isSpacer(b) ? { from: page!.prims.length, y } : undefined;
    page!.prims.push(...b.prims.map((p) => shift(p, x0 + pad, y)));
    y += b.height;
    page!.paper.h = y + pad - top;
  };
  const open = () => {
    page = {
      width: A4.width,
      height: A4.height,
      paper: { x: x0, y: top, w: paperW, h: 0 },
      prims: [],
    };
    pages.push(page);
    y = top + pad;
    if (pages.length > 1) {
      const { businessName } = r.issuer as unknown as Issuer;
      place(k.text(`${businessName} receipt (continued)`, 'center', 0.9));
      place(k.rule());
    }
  };
  open();
  for (const b of blocks) {
    if (y + b.height > bottom) {
      // No divider at the foot of a page, nor a second one under the continuation line.
      if (lastSpacer) {
        page!.prims.splice(lastSpacer.from);
        y = lastSpacer.y;
        page!.paper.h = y + pad - top;
      }
      open();
      if (isSpacer(b)) continue;
    }
    place(b);
  }
  return pages;
}

/** Renders a receipt as PDF (see layoutReceipt). */
export function renderReceiptPdf(
  r: ReceiptDetail,
  format: PdfFormat,
  logoOrImages?: Buffer | ReceiptPdfImages,
): Promise<Buffer> {
  const issuer = r.issuer as unknown as Issuer;
  const title =
    r.id === 'draft'
      ? `${issuer.businessName} draft receipt`
      : `${issuer.businessName} receipt ${r.receiptNumber}`;
  const doc = newDocument(title);

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const cleanup = () => {
      doc.removeAllListeners('data');
      doc.removeAllListeners('end');
      doc.removeAllListeners('error');
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err instanceof Error ? err : new Error('PDF rendering failed'));
    };

    doc.on('data', (chunk: Buffer) => {
      if (!settled) chunks.push(chunk);
    });
    doc.on('end', () => {
      if (settled) return;
      settled = true;
      const result = Buffer.concat(chunks);
      chunks.length = 0;
      cleanup();
      resolve(result);
    });
    doc.on('error', fail);

    try {
      const pages = layoutReceipt(r, format, logoOrImages, doc);
      for (const page of pages) {
        doc.addPage({ size: [page.width, page.height], margin: 0 });
        const { x, y, w, h } = page.paper;
        doc.rect(x, y, w, h).fill(PAPER);
        doc.fillColor(INK).strokeColor(INK);
        for (const p of page.prims) {
          if (p.t === 'rule') {
            doc.lineWidth(0.6).moveTo(p.x1, p.y).lineTo(p.x2, p.y);
            if (p.dashed) doc.dash(2, { space: 2 }).stroke().undash();
            else doc.stroke();
          } else if (p.t === 'image') {
            doc.image(p.data, p.x, p.y, { width: p.w, height: p.h });
          } else {
            const runs = fontRuns(p.text);
            // Tamil and Malayalam glyphs are reordered and merged by shaping, so viewers cannot
            // rebuild the text from them: give such lines their text as typed, for copy and search.
            const actual = runs.some((run) => SHAPED_SCRIPTS.has(run.font.key));
            if (actual) doc.markContent('Span', { actual: p.text });
            if (p.bold) doc.lineWidth(p.size * BOLD_STROKE);
            let cx = p.x;
            for (const run of runs) {
              doc.font(run.font.key).fontSize(p.size);
              doc.text(run.text, cx, p.y, {
                lineBreak: false,
                baseline: 'alphabetic',
                ...(p.bold && { fill: true, stroke: true }),
              });
              cx += doc.widthOfString(run.text);
            }
            if (actual) doc.endMarkedContent();
          }
        }
      }
      doc.end();
    } catch (err) {
      fail(err);
    }
  });
}
