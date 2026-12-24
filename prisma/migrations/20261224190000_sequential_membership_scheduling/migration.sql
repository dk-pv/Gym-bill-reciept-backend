-- CreateEnum
CREATE TYPE "MembershipPeriodStatus" AS ENUM ('ACTIVE', 'UPCOMING', 'EXPIRED', 'CANCELLED');

-- AlterTable
ALTER TABLE "membership_history"
  ADD COLUMN "status" "MembershipPeriodStatus" NOT NULL DEFAULT 'ACTIVE';

-- Backfill existing membership history rows using Asia/Kolkata calendar date without losing data.
UPDATE "membership_history"
SET "status" = 'EXPIRED'
WHERE "expiry_date" IS NOT NULL
  AND (
    "expiry_date" < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
    OR (
      "start_date" IS NOT NULL
      AND "expiry_date" > "start_date"
      AND "expiry_date" <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
    )
  );

UPDATE "membership_history"
SET "status" = 'UPCOMING'
WHERE "status" = 'ACTIVE'
  AND "start_date" IS NOT NULL
  AND "start_date" > (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date;

-- Ensure scheduled periods never invert their start and expiry dates.
ALTER TABLE "membership_history"
  ADD CONSTRAINT "membership_history_dates_valid"
    CHECK ("start_date" IS NULL OR "expiry_date" IS NULL OR "expiry_date" >= "start_date");

-- CreateIndex
CREATE INDEX "membership_history_member_id_status_start_date_idx"
  ON "membership_history"("member_id", "status", "start_date");
