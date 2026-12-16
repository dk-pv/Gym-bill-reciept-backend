# Receipt fonts

The BAR N BOX receipt is designed in **Mixcase** by Roman Melikhov. Mixcase is a paid font and is
**not included** in this repository. Until a licensed copy is installed, receipts use
**Noto Sans**, and the app says so under the preview ("The Mixcase font is not installed yet…").
It never substitutes another font silently.

## Licence (to be settled by the client)

- Mixcase is sold on MyFonts (<https://www.myfonts.com/collections/mixcase-font-roman-melikhov>) and Creative Market (<https://creativemarket.com/arbuz/5486803-Mixcase-Mixed-Case-Font>). It comes in two styles: **Mixcase Mixed** (mixed-height capitals) and **Mixcase Unmixed** (normal proportions). There is no bold.
- Free-download sites that list it (e.g. bestfonts.pro, which itself says the font is paid) give no licence. Their copies are not used.
- This app uses the font in two ways, and both must be covered:
  1. **Embedded in the PDFs** the API generates on the front-desk PC (server-side embedding in electronic documents).
  2. **Sent to the browser** for the live preview and printing (web-font use, on a local address only).
- MyFonts' standard *Desktop* licence does **not** allow this: it excludes hosting the font online, embedding it in apps, and installing it on a server. Ask the foundry, or MyFonts, which licence covers the two uses above (likely *Webfont* plus *Electronic Document* or *App*). Get the answer in writing before installing the font.
- The client chooses the style (Mixed or Unmixed) to match the reference receipt.

## Installing the licensed file

1. Copy the font file to `backend/assets/fonts/Mixcase.ttf` (or `Mixcase.otf`).
   - The file is git-ignored, so it is never published with the code.
2. Restart the API. Its log no longer warns "Mixcase is not installed". The API refuses fonts whose embedding flag forbids embedding.
3. Reload the receipt page. The notice under the preview disappears, and the preview, PDFs and printouts use Mixcase.
4. Check a test receipt's PDF. Its fonts should list Mixcase, plus Noto Sans only for characters Mixcase lacks.

## Characters Mixcase does not have

The vendor lists Mixcase's coverage as Latin. The **₹** sign, Tamil and Malayalam are very likely missing. For each character, the receipt uses the first font that has it:

1. Mixcase (when installed)
2. Noto Sans: ₹, Latin with accents, Greek, Cyrillic
3. Noto Sans Tamil
4. Noto Sans Malayalam

The browser preview follows the same order with the same files, served by the API at `/api/v1/fonts/…`.

Characters that none of these fonts have (emoji, Chinese, …) are refused when a receipt or item is saved, with a message naming them. A receipt can never print empty boxes.

The Noto fonts are in `backend/assets/fonts/` under the SIL Open Font License 1.1 (`OFL-Noto.txt`). That licence allows embedding and redistribution.

## What has been verified

- With Noto Sans (Mixcase not installed): ₹, accented Latin, Tamil and Malayalam render correctly in the PDF, the preview and the browser printout. The PDF embeds only the subset of the fonts it uses.
- **Copying text from a PDF:** Tamil and Malayalam are drawn as shaped glyphs (letters reordered and joined), which viewers cannot turn back into text. Lines in those scripts therefore carry their text as typed (PDF `ActualText`). Viewers that read it, such as the PDF reader used for this check, copy and search them exactly. Viewers that ignore it, such as xpdf 4.00 `pdftotext`, copy those lines wrongly or not at all. Latin lines copy correctly everywhere.
- **Not verified:** Mixcase itself, because no licensed file is available. After installing it, check a receipt with ₹ and with Tamil and Malayalam names on screen, in the PDF and on paper.
