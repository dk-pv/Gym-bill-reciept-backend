-- Personal Training validity start/end date snapshots on receipt_items.
-- Purely additive and nullable so all existing pre-migration PT and non-PT receipts remain intact.

ALTER TABLE "receipt_items"
  ADD COLUMN "pt_start_date" DATE,
  ADD COLUMN "pt_end_date" DATE;

ALTER TABLE "receipt_items"
  ADD CONSTRAINT "receipt_items_pt_dates_pair"
    CHECK (("pt_start_date" IS NULL) = ("pt_end_date" IS NULL)),
  ADD CONSTRAINT "receipt_items_pt_dates_order"
    CHECK ("pt_start_date" IS NULL OR "pt_end_date" >= "pt_start_date"),
  ADD CONSTRAINT "receipt_items_pt_dates_require_pt_line"
    CHECK (
      "pt_start_date" IS NULL
      OR ("pt_sections" IS NOT NULL AND "pt_duration_months" IS NOT NULL)
    );
