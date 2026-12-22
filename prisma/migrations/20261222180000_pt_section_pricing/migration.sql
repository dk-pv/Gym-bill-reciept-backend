-- Personal Training section-based pricing snapshots on receipt_items.
-- All columns are nullable and purely additive so existing receipts remain unchanged.

ALTER TABLE "receipt_items"
  ADD COLUMN "pt_sections" INTEGER,
  ADD COLUMN "pt_duration_months" INTEGER,
  ADD COLUMN "pt_rate_per_section" DECIMAL(12, 2);

ALTER TABLE "receipt_items"
  ADD CONSTRAINT "receipt_items_pt_sections_check"
    CHECK ("pt_sections" IS NULL OR ("pt_sections" >= 1 AND "pt_sections" <= 100)),
  ADD CONSTRAINT "receipt_items_pt_duration_months_check"
    CHECK ("pt_duration_months" IS NULL OR ("pt_duration_months" >= 1 AND "pt_duration_months" <= 12)),
  ADD CONSTRAINT "receipt_items_pt_rate_per_section_check"
    CHECK ("pt_rate_per_section" IS NULL OR "pt_rate_per_section" > 0);
