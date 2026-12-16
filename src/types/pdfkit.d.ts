// pdfkit has openImage (used by image()) but @types/pdfkit does not declare it.
declare namespace PDFKit {
  interface PDFDocument {
    openImage(src: Buffer): { width: number; height: number };
  }
}
