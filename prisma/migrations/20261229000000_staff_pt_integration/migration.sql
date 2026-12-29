-- Per-staff Personal Training configuration on existing admins table (STAFF role only)
-- and immutable PT staff snapshots on receipt_items.
-- Forward-only, additive, and safe for existing production data.
-- Existing gym_settings.pt_enabled / pt_rate_per_session and pre-migration receipt_items rows remain intact.

ALTER TABLE "admins"
  ADD COLUMN "pt_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pt_rate_per_session" DECIMAL(12, 2) NOT NULL DEFAULT 0.00;

ALTER TABLE "admins"
  ADD CONSTRAINT "admins_pt_rate_nonneg"
    CHECK ("pt_rate_per_session" >= 0),
  ADD CONSTRAINT "admins_pt_enabled_requires_rate"
    CHECK (NOT "pt_enabled" OR "pt_rate_per_session" > 0),
  ADD CONSTRAINT "admins_pt_staff_role_only"
    CHECK (NOT "pt_enabled" OR "role" = 'STAFF');

CREATE INDEX "admins_pt_active_idx"
  ON "admins"("role", "active", "pt_enabled")
  WHERE "pt_enabled" = true;

ALTER TABLE "receipt_items"
  ADD COLUMN "pt_staff_id" UUID,
  ADD COLUMN "pt_staff_name" VARCHAR(120);

-- ON DELETE RESTRICT (never SET NULL) because receipt_items_immutable_row blocks UPDATEs on receipt_items.
ALTER TABLE "receipt_items"
  ADD CONSTRAINT "receipt_items_pt_staff_id_fkey"
    FOREIGN KEY ("pt_staff_id") REFERENCES "admins"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "receipt_items_pt_staff_id_idx"
  ON "receipt_items"("pt_staff_id");

ALTER TABLE "receipt_items"
  ADD CONSTRAINT "receipt_items_pt_staff_pair"
    CHECK (("pt_staff_id" IS NULL) = ("pt_staff_name" IS NULL)),
  ADD CONSTRAINT "receipt_items_pt_staff_requires_pt_line"
    CHECK ("pt_staff_id" IS NULL OR "pt_sections" IS NOT NULL),
  ADD CONSTRAINT "receipt_items_pt_staff_name_nonblank"
    CHECK ("pt_staff_name" IS NULL OR btrim("pt_staff_name") <> '');
