-- Persistent Business Logo Size percentage (50% to 180%, default 100%) on gym_settings.
-- Forward-only, additive, and safe for existing production data.
-- Existing gym_settings rows automatically receive 100; historical receipts without this
-- field in their issuer JSON snapshot continue rendering at 100%.

ALTER TABLE "gym_settings"
  ADD COLUMN "logo_size_percent" INTEGER NOT NULL DEFAULT 100;

ALTER TABLE "gym_settings"
  ADD CONSTRAINT "gym_settings_logo_size_percent_range"
    CHECK ("logo_size_percent" BETWEEN 50 AND 180);
