# GST mode

GST is **off** by default and must stay off until the points below are confirmed with the gym's
chartered accountant. This file describes what the software does. It is not tax advice.

## What the software does

| | GST off (default) | GST on |
|---|---|---|
| Receipt title | `RECEIPT` | `TAX INVOICE` |
| Tax on the receipt | none; every item rate is treated as 0 | CGST and SGST, half the item rate each |
| Gym GSTIN / legal name printed | no | yes (both required before GST can be switched on) |
| SAC code per line | no | yes, if set on the item |

- **One setting for every receipt: prices include or exclude GST.**
  - *Inclusive:* the catalogue price is the final price, and the tax is taken out of it: `tax = amount × rate / (100 + rate)`.
  - *Exclusive:* the tax is added on top: `tax = amount × rate / 100`.
- **Rates are set per catalogue item.** There is no default rate, and 18% is never assumed. An item without a rate has 0% GST.
- **Discounts** are spread over the lines in proportion to their value before tax is calculated. Tax is therefore charged on the discounted value.
- **Rounding:** each line's CGST and SGST are rounded half-up to the paisa. The receipt total is the sum of the lines.
- **Snapshots:** each receipt stores the GST mode, the inclusive/exclusive choice, every line's rate, SAC code and tax, and the gym's GSTIN and legal name as they were when the receipt was issued. Changing settings or the catalogue later never changes an issued receipt.
- **Receipt numbers** are `PREFIX/YY-YY/NNNNN`, at most 16 characters (a prefix of up to 4 characters). They are consecutive and unique within each financial year.
- **One number series.** Receipts issued with GST off and with GST on share the same series in a financial year. If the accountant wants tax invoices numbered separately, that must be built first.

## Confirm before switching GST on

1. **Registration.** The GSTIN is active, and the legal name matches the registration certificate. The software checks the GSTIN's format and check digit only, not whether it is registered.
2. **Rate and SAC code for each item.** Get them from the accountant and enter them on each catalogue item. GST cannot be switched on while any active item has no SAC code.
3. **Inclusive or exclusive.** Decide whether the listed prices include GST (the `pricesIncludeGst` setting). Switching this changes what members pay for the same catalogue price.
4. **Intra-state supply only.** The software issues CGST + SGST only. It has **no IGST**. Confirm that every receipt is intra-state; if not, IGST support has to be built first.
5. **Required invoice fields.** Ask the accountant to compare a sample `TAX INVOICE` PDF with the tax-invoice rules. Known gaps today:
   - No recipient GSTIN field. B2B invoices for registered businesses are not supported.
   - No signature or "authorised signatory" line.
   - No state name or state code is printed.
   - No e-invoice IRN or QR code. Check whether the gym's turnover requires e-invoicing.
6. **Corrections.** A wrong receipt is voided and reissued under a new number. The void keeps its number and stays in history. Confirm that this fits the gym's process, since the software does not produce credit notes.
7. **Composition scheme.** If the gym is registered under a scheme that does not allow it to collect tax, keep GST off.

Phase 1 has **no Settings screen**: the BAR N BOX details are fixed, and GST is off. After all of the above is confirmed, a developer enters the GSTIN and legal name through the API (`PUT /api/v1/settings`, from the front-desk PC). Then choose inclusive or exclusive, switch GST on, and issue one test receipt for the accountant to check. Void the test receipt afterwards.
