// The small part of fontkit (pdfkit's own font engine) this app uses; fontkit ships no types.
declare module 'fontkit' {
  export interface Font {
    familyName: string;
    hasGlyphForCodePoint(codePoint: number): boolean;
    'OS/2'?: { fsType?: { noEmbedding?: boolean } };
  }
  export function create(buffer: Buffer): Font;
}
