-- Independent Personal Training configuration stored on gym_settings singleton
-- so Personal Training never depends on a normal membership plan row.
-- Forward-only, additive, and safe for existing production data.
-- Rollback (if ever needed): DROP the two CHECK constraints and two added columns;
-- existing receipt_items snapshots and membership_plans rows are unaffected.

ALTER TABLE "gym_settings"
  ADD COLUMN "pt_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pt_rate_per_session" DECIMAL(12, 2) NOT NULL DEFAULT 0.00;

-- Safely preserve any previously configured VARIABLE / PT plan rate without
-- modifying or deleting existing membership_plans or catalogue_items rows.
UPDATE "gym_settings" AS gs
SET
  "pt_enabled" = (mp."active" AND mp."archived_at" IS NULL AND mp."price" > 0),
  "pt_rate_per_session" = CASE WHEN mp."price" > 0 THEN mp."price" ELSE 0.00 END
FROM (
  SELECT "active", "archived_at", "price"
  FROM "membership_plans"
  WHERE "pricing_type" = 'VARIABLE' OR "plan_code" = 'PT'
  ORDER BY ("plan_code" = 'PT') DESC, "updated_at" DESC
  LIMIT 1
) AS mp
WHERE gs."id" = 1;

ALTER TABLE "gym_settings"
  ADD CONSTRAINT "gym_settings_pt_rate_nonneg"
    CHECK ("pt_rate_per_session" >= 0),
  ADD CONSTRAINT "gym_settings_pt_enabled_requires_rate"
    CHECK (NOT "pt_enabled" OR "pt_rate_per_session" > 0);
