import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  Controller,
  Get,
  Header,
  Logger,
  NotFoundException,
  Param,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ValidateBy } from 'class-validator';
import { create, type Font } from 'fontkit';

/**
 * Receipt typography, shared by the PDF renderer and (served over HTTP) the browser preview,
 * so both draw with the same font files.
 *
 * Mixcase is the client's chosen font. It is a commercial font: the client installs their
 * licensed file as assets/fonts/Mixcase.ttf (or .otf); it is never committed (docs/FONTS.md).
 * The bundled Noto fonts (SIL Open Font License) supply what Mixcase lacks, character by
 * character: the rupee sign, accented Latin, Tamil and Malayalam. Until Mixcase is installed,
 * Noto Sans draws everything and the app says so (GET /fonts, the editor's notice, the log).
 */
export const FONT_DIR = fileURLToPath(
  new URL('../../assets/fonts/', import.meta.url),
);

export interface ReceiptFont {
  /** Name in URLs and in the PDF; also the CSS family suffix. */
  key: string;
  file: string;
  data: Buffer;
  font: Font;
}

const log = new Logger('ReceiptFonts');

function load(key: string, file: string): ReceiptFont | undefined {
  const path = FONT_DIR + file;
  if (!existsSync(path)) return undefined;
  try {
    const data = readFileSync(path);
    const font = create(data);
    if (font['OS/2']?.fsType?.noEmbedding) {
      log.error(`${file} does not permit embedding; it will not be used`);
      return undefined;
    }
    return { key, file, data, font };
  } catch (e) {
    log.error(`${file} could not be read as a font: ${(e as Error).message}`);
    return undefined;
  }
}

const mixcase = load('mixcase', 'Mixcase.ttf') ?? load('mixcase', 'Mixcase.otf');
if (!mixcase) {
  log.warn(
    'Mixcase is not installed (assets/fonts/Mixcase.ttf): receipts use the Noto Sans substitute',
  );
}

/** In order of preference: each character uses the first font that has it. */
export const RECEIPT_FONTS: ReceiptFont[] = [
  mixcase,
  load('noto-sans', 'NotoSans-Regular.ttf'),
  load('noto-sans-tamil', 'NotoSansTamil-Regular.ttf'),
  load('noto-sans-malayalam', 'NotoSansMalayalam-Regular.ttf'),
].filter((f): f is ReceiptFont => !!f);

export const mixcaseInstalled = !!mixcase;
/**
 * Explicit opt-in gate preventing a PDF-only / Desktop-only licensed Mixcase file from
 * being served publicly via HTTP unless the client confirms Webfont license coverage.
 */
export const mixcaseWebfontEnabled =
  mixcaseInstalled && process.env.ALLOW_MIXCASE_WEBFONT === 'true';

export function isFontPubliclyServable(key: string): boolean {
  if (key === 'mixcase') return mixcaseWebfontEnabled;
  return RECEIPT_FONTS.some((f) => f.key === key);
}

/** Marks and joiners belong with the character before them (Indic vowel signs, ZWJ/ZWNJ). */
const JOINS_PREVIOUS = /^(?:\p{M}|\u200c|\u200d|[\ufe00-\ufe0f])$/u;

export interface FontRun {
  font: ReceiptFont;
  text: string;
}

/** Splits text into runs that each one font can draw. Unsupported characters get the first font. */
export function fontRuns(text: string): FontRun[] {
  const runs: FontRun[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const prev = runs.at(-1);
    const font =
      prev && JOINS_PREVIOUS.test(ch) && prev.font.font.hasGlyphForCodePoint(cp)
        ? prev.font
        : (RECEIPT_FONTS.find((f) => f.font.hasGlyphForCodePoint(cp)) ??
          RECEIPT_FONTS[0]);
    if (prev?.font === font) prev.text += ch;
    else runs.push({ font, text: ch });
  }
  return runs;
}

/** Control characters (NUL breaks PostgreSQL) and the bidi overrides that can make text read backwards. */
const CONTROL = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;
const codePoint = (ch: string) =>
  `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** Why text cannot be stored and printed on a receipt, or undefined when it can. */
export function receiptTextProblem(value: unknown, multiline = false) {
  if (typeof value !== 'string') return 'must be text';
  if (!/\S/.test(value)) return 'must not be blank';
  const control = [...new Set(value.match(CONTROL))].filter(
    (ch) => !(multiline && ch === '\n'),
  );
  if (control.length)
    return `must not contain ${multiline ? 'control characters other than line breaks' : 'line breaks or control characters'} (${control.map(codePoint).join(' ')})`;
  const missing = unsupportedCharacters(value);
  if (missing.length)
    return `contains characters the receipt cannot print: ${missing.join(' ')}`;
  return undefined;
}

/**
 * Validates text that is stored and printed: not blank, no control characters (line breaks
 * only when `multiline`), and every character drawable by the receipt fonts.
 */
export const ReceiptText = (multiline = false) =>
  ValidateBy({
    name: 'receiptText',
    validator: {
      validate: (value) => !receiptTextProblem(value, multiline),
      defaultMessage: (args) =>
        `${args?.property} ${receiptTextProblem(args?.value, multiline)}`,
    },
  });

/** Characters no receipt font can draw (they would print as empty boxes). */
export function unsupportedCharacters(text: string): string[] {
  const missing = new Set<string>();
  for (const ch of text) {
    if (ch === '\n') continue;
    const cp = ch.codePointAt(0)!;
    if (!RECEIPT_FONTS.some((f) => f.font.hasGlyphForCodePoint(cp)))
      missing.add(ch);
  }
  return [...missing];
}

@ApiTags('receipts')
@Controller('fonts')
export class FontsController {
  /** Which receipt fonts are installed and web-servable, for the editor's font notice. */
  @Get()
  list() {
    const publicFonts = RECEIPT_FONTS.filter((f) =>
      isFontPubliclyServable(f.key),
    );
    return {
      mixcaseInstalled,
      mixcaseWebfontEnabled,
      fonts: publicFonts.map((f) => ({ key: f.key, family: f.font.familyName })),
    };
  }

  /** A receipt font file, for the browser preview (same files as the PDFs). */
  @Get(':key')
  @Header('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin') // loaded by the web app's origin
  file(@Param('key') key: string) {
    if (!isFontPubliclyServable(key)) {
      throw new NotFoundException('Font not installed');
    }
    const font = RECEIPT_FONTS.find((f) => f.key === key);
    if (!font) throw new NotFoundException('Font not installed');
    const otf = font.data.subarray(0, 4).toString('latin1') === 'OTTO';
    return new StreamableFile(font.data, {
      type: otf ? 'font/otf' : 'font/ttf',
    });
  }
}
