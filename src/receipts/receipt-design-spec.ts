/**
 * Canonical BAR N BOX receipt design tokens shared by backend PDF generation
 * (`receipt-pdf.ts`) and mirrored identically in the frontend HTML preview
 * (`gym-billing-system/lib/receipt-design-spec.ts`).
 *
 * Kept standalone inside each repository because Render and Vercel build and
 * deploy `backend/` and `gym-billing-system/` independently.
 * Always update both mirrors and `globals.css` together.
 */
export type SupportedPaperWidth = 80 | 100 | 120;

export interface PaperWidthDesignSpec {
  widthMm: SupportedPaperWidth;
  paddingMm: number;
  baseSizePt: number;
  lineHeight: number;
  logoMaxHeightMm: number;
  a4Scale: number;
}

export const RECEIPT_DESIGN_SPEC = {
  paperColor: '#D8CCB4',
  inkColor: '#1E1A15',
  defaultPaperWidthMm: 100 as SupportedPaperWidth,
  defaultValidityLabel: 'MEMBERSHIP VALID THRU',
  titleScale: 1.33,
  headingScale: 1.2,
  messageScale: 0.95,
  sublineScale: 0.9,
  ruleHeightEm: 2.4,
  solidHeightEm: 0.7,
  gapHeightEm: 1.1,
  itemGapEm: 0.35,
  logoBottomGapEm: 0.6,
  rowGapEm: 1,
  ruleStrokePt: 0.6,
  ruleDashPt: 2,
  ruleDashGapPt: 2,
  boldStrokeRatio: 1 / 28,
  logoMaxWidthRatio: 0.6,
  defaultLogoSizePercent: 100,
  minLogoSizePercent: 50,
  maxLogoSizePercent: 180,
  a4: {
    widthPt: 595.28,
    heightPt: 841.89,
    marginMm: 15,
  },
  papers: {
    80: {
      widthMm: 80,
      paddingMm: 5.5,
      baseSizePt: 8.4,
      lineHeight: 1.6,
      logoMaxHeightMm: 18,
      a4Scale: 1.5,
    },
    100: {
      widthMm: 100,
      paddingMm: 6.5,
      baseSizePt: 9.0,
      lineHeight: 1.58,
      logoMaxHeightMm: 21,
      a4Scale: 1.35,
    },
    120: {
      widthMm: 120,
      paddingMm: 7.5,
      baseSizePt: 9.6,
      lineHeight: 1.55,
      logoMaxHeightMm: 24,
      a4Scale: 1.25,
    },
  } as Record<SupportedPaperWidth, PaperWidthDesignSpec>,
} as const;

export const PAPER = RECEIPT_DESIGN_SPEC.paperColor;
export const INK = RECEIPT_DESIGN_SPEC.inkColor;
export const DEFAULT_LOGO_SIZE_PERCENT =
  RECEIPT_DESIGN_SPEC.defaultLogoSizePercent;
export const MIN_LOGO_SIZE_PERCENT = RECEIPT_DESIGN_SPEC.minLogoSizePercent;
export const MAX_LOGO_SIZE_PERCENT = RECEIPT_DESIGN_SPEC.maxLogoSizePercent;

export function resolvePaperWidthMm(widthMm?: number | null): SupportedPaperWidth {
  if (widthMm === 80 || widthMm === 100 || widthMm === 120) {
    return widthMm;
  }
  return RECEIPT_DESIGN_SPEC.defaultPaperWidthMm;
}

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

export const normalizeBrandLabel = (value: string) =>
  value
    .replace(/^[\s—–-]+|[\s—–-]+$/g, '')
    .trim()
    .toLowerCase();

/** Normalizes decimal GST rates so Preview and PDF print identical text ("18", "2.5", "0"). */
export function normalizeGstRateDisplay(value: string | number): string {
  const num = Number(value);
  return Number.isFinite(num) ? String(num) : String(value).trim();
}
