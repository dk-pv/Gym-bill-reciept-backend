import PDFDocument from 'pdfkit';
import type { Decimal } from '../common/money.js';
import type { Issuer, ReceiptDetail } from './receipts.service.js';
import { fontRuns, RECEIPT_FONTS } from './receipt-fonts.js';

export type PdfFormat = 'a4' | 'thermal';

/**
 * The one BAR N BOX receipt design, as a PDF. The browser preview draws the same lines in
 * the same order (gym-billing-system/components/bnb-receipt.tsx): change both together.
 *
 * 80 mm (thermal) is the primary format: one page as long as the receipt. A4 draws the same
 * receipt 1.5x larger, centred, continuing on further pages between whole rows.
 */
const MM = 72 / 25.4;
const A4 = { width: 595.28, height: 841.89, margin: 15 * MM };
/** Receipt paper and ink colours (sampled by eye from the client's reference). */
export const PAPER = '#EADFCB';
export const INK = '#1E1A15';
const WIDTH = 80 * MM; // paper
const PADDING = 4 * MM; // 72 mm print area
const BASE_SIZE = 8.5; // pt
const LINE = 1.5; // line height, in font sizes

const INR = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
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
  hour12: true,
});

export const money = (d: Decimal) => `₹${INR.format(Number(d.toFixed(2)))}`;
/** A calendar date column (stored as UTC midnight) as DD/MM/YYYY. */
const day = (d: Date) =>
  d.toISOString().slice(0, 10).split('-').reverse().join('/');
const PAYMENT_LABEL = {
  CASH: 'CASH',
  UPI: 'UPI',
  CARD: 'CARD',
  BANK_TRANSFER: 'BANK TRANSFER',
};

/** Throws if pdfkit cannot draw the image, so a bad logo upload never breaks a receipt. */
export function assertDrawableImage(data: Buffer) {
  new PDFDocument({ size: [10, 10] }).image(data, 0, 0, { width: 10 });
}

// ---------------------------------------------------------------------------------------
// Layout: measured primitives, positioned before anything is drawn.

export type Prim =
  | { t: 'text'; text: string; x: number; y: number; size: number; width: number }
  | { t: 'rule'; x1: number; x2: number; y: number }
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

function layoutKit(doc: PDFKit.PDFDocument, scale: number) {
  const inner = (WIDTH - 2 * PADDING) * scale;
  const base = BASE_SIZE * scale;

  const measure = (text: string, size: number) =>
    fontRuns(text).reduce(
      (w, r) => w + doc.font(r.font.key).fontSize(size).widthOfString(r.text),
      0,
    );

  /** Greedy word wrap; a word longer than the line breaks between characters. */
  const wrap = (text: string, width: number, size: number) => {
    const lines: string[] = [];
    let line = '';
    const push = () => {
      lines.push(line.trimEnd());
      line = '';
    };
    for (const word of text.split(/(?<= )/)) {
      if (measure(line + word.trimEnd(), size) <= width) {
        line += word;
        continue;
      }
      if (line) push();
      if (measure(word.trimEnd(), size) <= width) {
        line = word;
        continue;
      }
      for (const { segment } of graphemes.segment(word)) {
        if (line && measure(line + segment, size) > width) push();
        line += segment;
      }
    }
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
  ): Prim => {
    const w = measure(text, size);
    const left =
      align === 'left' ? x : align === 'right' ? x + width - w : x + (width - w) / 2;
    return { t: 'text', text, x: left, y: top + size * 1.1, size, width: w };
  };

  const kit = {
    inner,
    base,
    /** Wrapped text across the receipt width. */
    text(text: string, align: 'left' | 'center' = 'center', rel = 1): Block {
      const size = base * rel;
      const lines = wrap(text, inner, size);
      return {
        height: lines.length * size * LINE,
        prims: lines.map((l, i) =>
          textLine(l, 0, inner, i * size * LINE, size, align),
        ),
      };
    },
    /**
     * Label on the left, value on the right. When they do not fit on one line, the side
     * that is naturally narrower keeps its width (up to half) and the other side wraps,
     * so the two columns can never overlap.
     */
    row(left: string, right: string, rel = 1): Block {
      const size = base * rel;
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
      const lh = size * LINE;
      return {
        height: Math.max(ls.length, rs.length) * lh,
        prims: [
          ...ls.map((l, i) => textLine(l, 0, leftW, i * lh, size, 'left')),
          ...rs.map((l, i) =>
            textLine(l, inner - rightW, rightW, i * lh, size, 'right'),
          ),
        ],
      };
    },
    rule(): Block {
      const h = base * LINE * 0.8;
      return { height: h, prims: [{ t: 'rule', x1: 0, x2: inner, y: h / 2 }] };
    },
    image(data: Buffer): Block {
      const img = doc.openImage(data);
      const [boxW, boxH] = [inner * 0.6, 18 * MM * scale];
      const k = Math.min(boxW / img.width, boxH / img.height);
      const [w, h] = [img.width * k, img.height * k];
      return {
        height: h + base * 0.6,
        prims: [{ t: 'image', data, x: (inner - w) / 2, y: 0, w, h }],
      };
    },
    /** Blocks kept together, e.g. an item's name, amount and quantity line. */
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

/** The receipt's content, top to bottom, in the order of the reference receipt. */
function receiptBlocks(
  r: ReceiptDetail,
  k: ReturnType<typeof layoutKit>,
  logo?: Buffer,
): Block[] {
  const issuer = r.issuer as unknown as Issuer;
  const lines = (text: string | null, rel = 1) =>
    (text ?? '')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => k.text(l, 'center', rel));
  const b: Block[] = [];

  if (logo) b.push(k.image(logo));
  b.push(k.text(issuer.businessName, 'center', 2.1));
  b.push(...lines(issuer.address), ...lines(issuer.phone));
  if (r.gstApplied) {
    b.push(k.text(`${issuer.gstLegalName} | GSTIN ${issuer.gstin}`));
    b.push(k.text('TAX INVOICE', 'center', 1.2));
  }
  if (r.status === 'VOID') {
    b.push(k.text(`*** VOID *** ${r.voidReason ?? ''}`, 'center', 1.2));
  }
  b.push(k.rule());
  b.push(k.row('RECEIPT NO', r.receiptNumber));
  b.push(k.row('DATE', IST_DATE.format(r.issuedAt)));
  b.push(k.row('TIME', IST_TIME.format(r.issuedAt).toUpperCase()));
  b.push(k.rule());
  b.push(k.row('MEMBER', r.memberName));
  b.push(k.row('MEMBER ID', r.memberCode ?? '-'));
  b.push(k.row('MEMBERSHIP', r.membershipType ?? '-'));
  b.push(k.rule());
  for (const item of r.items) {
    const tax = r.gstApplied ? ` | GST ${item.gstRate.toString()}%` : '';
    b.push(
      k.stack([
        k.row(item.name, money(item.amount)),
        k.text(`${item.quantity} x ${money(item.unitPrice)}${tax}`, 'left', 0.9),
      ]),
    );
  }
  b.push(k.rule());
  // The totals and the payment rows are each kept on one A4 page.
  b.push(
    k.stack([
      k.row('SUBTOTAL', money(r.subtotal)),
      k.row('DISCOUNT', `-${money(r.discount)}`),
      ...(r.gstApplied
        ? [
            k.row('TAXABLE VALUE', money(r.taxableAmount)),
            k.row('CGST', money(r.cgstAmount)),
            k.row('SGST', money(r.sgstAmount)),
          ]
        : []),
      k.row('TOTAL', money(r.total), 1.3),
    ]),
  );
  b.push(k.rule());
  b.push(
    k.stack([
      k.row('PAYMENT', PAYMENT_LABEL[r.paymentMethod]),
      ...(r.paymentMethod === 'CASH'
        ? [k.row('CASH', money(r.amountReceived)), k.row('CHANGE', money(r.changeDue))]
        : [k.row('AMOUNT PAID', money(r.amountReceived))]),
    ]),
  );
  b.push(k.rule());
  b.push(
    k.text(
      `MEMBERSHIP VALID THRU: ${r.membershipEnd ? day(r.membershipEnd) : '-'}`,
    ),
  );
  b.push(k.rule());
  if (r.reissuedFrom) {
    b.push(k.text(`Replaces ${r.reissuedFrom.receiptNumber}`, 'center', 0.9));
  }
  if (r.notes) b.push(k.text(`Note: ${r.notes}`, 'left', 0.9));
  b.push(...lines(issuer.receiptFooter));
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
  logo?: Buffer,
  doc = newDocument(''),
): Page[] {
  const scale = format === 'a4' ? 1.5 : 1;
  const k = layoutKit(doc, scale);
  const blocks = receiptBlocks(r, k, logo);
  const pad = PADDING * scale;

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
        width: WIDTH,
        height,
        paper: { x: 0, y: 0, w: WIDTH, h: height },
        prims,
      },
    ];
  }

  // A4: whole rows only; a continuation line heads every further page.
  const paperW = WIDTH * scale;
  const x0 = (A4.width - paperW) / 2;
  const top = A4.margin;
  const bottom = A4.height - A4.margin - pad;
  const pages: Page[] = [];
  let page: Page | undefined;
  let y = 0;
  const place = (b: Block) => {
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
      place(k.text(`${r.receiptNumber} (continued)`, 'center', 0.9));
      place(k.rule());
    }
  };
  open();
  for (const b of blocks) {
    if (y + b.height > bottom) open();
    place(b);
  }
  return pages;
}

/** Renders a receipt as PDF (see layoutReceipt). */
export function renderReceiptPdf(
  r: ReceiptDetail,
  format: PdfFormat,
  logo?: Buffer,
): Promise<Buffer> {
  const issuer = r.issuer as unknown as Issuer;
  const doc = newDocument(`${issuer.businessName} receipt ${r.receiptNumber}`);
  const pages = layoutReceipt(r, format, logo, doc);

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    for (const page of pages) {
      doc.addPage({ size: [page.width, page.height], margin: 0 });
      const { x, y, w, h } = page.paper;
      doc.rect(x, y, w, h).fill(PAPER);
      doc.fillColor(INK).strokeColor(INK).lineWidth(0.6);
      for (const p of page.prims) {
        if (p.t === 'rule') {
          doc
            .moveTo(p.x1, p.y)
            .lineTo(p.x2, p.y)
            .dash(2, { space: 2 })
            .stroke()
            .undash();
        } else if (p.t === 'image') {
          doc.image(p.data, p.x, p.y, { width: p.w, height: p.h });
        } else {
          let cx = p.x;
          for (const run of fontRuns(p.text)) {
            doc.font(run.font.key).fontSize(p.size);
            doc.text(run.text, cx, p.y, {
              lineBreak: false,
              baseline: 'alphabetic',
            });
            cx += doc.widthOfString(run.text);
          }
        }
      }
    }
    doc.end();
  });
}
