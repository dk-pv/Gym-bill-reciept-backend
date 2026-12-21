-- CreateEnum
CREATE TYPE "DurationUnit" AS ENUM ('DAYS', 'WEEKS', 'MONTHS', 'YEARS');

-- CreateEnum
CREATE TYPE "PricingType" AS ENUM ('FIXED', 'VARIABLE');

-- CreateEnum
CREATE TYPE "MemberStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'EXPIRED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "MemberGender" AS ENUM ('MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY');

-- CreateEnum
CREATE TYPE "MemberIdYearMode" AS ENUM ('NONE', 'CALENDAR_YEAR', 'FINANCIAL_YEAR');

-- AlterTable
ALTER TABLE "gym_settings" ADD COLUMN     "member_id_digits" INTEGER NOT NULL DEFAULT 4,
ADD COLUMN     "member_id_prefix" VARCHAR(12) NOT NULL DEFAULT 'BNB',
ADD COLUMN     "member_id_separator" VARCHAR(4) NOT NULL DEFAULT '-',
ADD COLUMN     "member_id_start_number" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "member_id_year_mode" "MemberIdYearMode" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "paper_width_mm" INTEGER NOT NULL DEFAULT 100;

-- AlterTable
ALTER TABLE "receipts" ADD COLUMN     "member_id" UUID,
ADD COLUMN     "membership_plan_id" UUID,
ADD COLUMN     "paper_width_mm" INTEGER NOT NULL DEFAULT 80;

-- CreateTable
CREATE TABLE "membership_plans" (
    "id" UUID NOT NULL,
    "plan_code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(300),
    "duration_value" INTEGER NOT NULL,
    "duration_unit" "DurationUnit" NOT NULL DEFAULT 'MONTHS',
    "pricing_type" "PricingType" NOT NULL DEFAULT 'FIXED',
    "price" DECIMAL(12,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "archived_at" TIMESTAMPTZ(3),
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "catalogue_item_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "membership_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_id_counters" (
    "scope_key" VARCHAR(30) NOT NULL,
    "last_number" INTEGER NOT NULL,

    CONSTRAINT "member_id_counters_pkey" PRIMARY KEY ("scope_key")
);

-- CreateTable
CREATE TABLE "issued_member_codes" (
    "member_code" VARCHAR(40) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issued_member_codes_pkey" PRIMARY KEY ("member_code")
);

-- CreateTable
CREATE TABLE "members" (
    "id" UUID NOT NULL,
    "member_code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "mobile" VARCHAR(15),
    "email" VARCHAR(160),
    "gender" "MemberGender",
    "date_of_birth" DATE,
    "address" VARCHAR(400),
    "membership_plan_id" UUID,
    "membership_plan_name" VARCHAR(120),
    "membership_start_date" DATE,
    "membership_expiry_date" DATE,
    "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" VARCHAR(500),
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_history" (
    "id" UUID NOT NULL,
    "member_id" UUID NOT NULL,
    "membership_plan_id" UUID,
    "plan_name" VARCHAR(120) NOT NULL,
    "plan_code" VARCHAR(30),
    "price_charged" DECIMAL(12,2),
    "event_type" VARCHAR(20) NOT NULL,
    "start_date" DATE,
    "expiry_date" DATE,
    "receipt_id" UUID,
    "notes" VARCHAR(300),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "membership_plans_plan_code_key" ON "membership_plans"("plan_code");

-- CreateIndex
CREATE UNIQUE INDEX "membership_plans_name_key" ON "membership_plans"("name");

-- CreateIndex
CREATE UNIQUE INDEX "membership_plans_catalogue_item_id_key" ON "membership_plans"("catalogue_item_id");

-- CreateIndex
CREATE INDEX "membership_plans_active_archived_at_display_order_idx" ON "membership_plans"("active", "archived_at", "display_order");

-- CreateIndex
CREATE UNIQUE INDEX "members_member_code_key" ON "members"("member_code");

-- CreateIndex
CREATE INDEX "members_name_idx" ON "members"("name");

-- CreateIndex
CREATE INDEX "members_mobile_idx" ON "members"("mobile");

-- CreateIndex
CREATE INDEX "members_status_membership_expiry_date_idx" ON "members"("status", "membership_expiry_date");

-- CreateIndex
CREATE INDEX "members_membership_plan_id_idx" ON "members"("membership_plan_id");

-- CreateIndex
CREATE INDEX "members_created_at_idx" ON "members"("created_at" DESC);

-- CreateIndex
CREATE INDEX "membership_history_member_id_created_at_idx" ON "membership_history"("member_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "membership_history_receipt_id_idx" ON "membership_history"("receipt_id");

-- CreateIndex
CREATE INDEX "receipts_member_id_idx" ON "receipts"("member_id");

-- CreateIndex
CREATE INDEX "receipts_membership_plan_id_idx" ON "receipts"("membership_plan_id");

-- AddForeignKey
ALTER TABLE "membership_plans" ADD CONSTRAINT "membership_plans_catalogue_item_id_fkey" FOREIGN KEY ("catalogue_item_id") REFERENCES "catalogue_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "members" ADD CONSTRAINT "members_membership_plan_id_fkey" FOREIGN KEY ("membership_plan_id") REFERENCES "membership_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_history" ADD CONSTRAINT "membership_history_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_history" ADD CONSTRAINT "membership_history_membership_plan_id_fkey" FOREIGN KEY ("membership_plan_id") REFERENCES "membership_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_history" ADD CONSTRAINT "membership_history_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_membership_plan_id_fkey" FOREIGN KEY ("membership_plan_id") REFERENCES "membership_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written: integrity constraints & safe transition to approved plans.
-- ---------------------------------------------------------------------------

ALTER TABLE "gym_settings"
  ADD CONSTRAINT "gym_settings_paper_width_valid" CHECK ("paper_width_mm" IN (80, 100, 120)),
  ADD CONSTRAINT "gym_settings_member_id_digits_valid" CHECK ("member_id_digits" BETWEEN 3 AND 8),
  ADD CONSTRAINT "gym_settings_member_id_start_valid" CHECK ("member_id_start_number" >= 1);

ALTER TABLE "receipts"
  ADD CONSTRAINT "receipts_paper_width_valid" CHECK ("paper_width_mm" IN (80, 100, 120));

ALTER TABLE "membership_plans"
  ADD CONSTRAINT "membership_plans_duration_positive" CHECK ("duration_value" >= 1),
  ADD CONSTRAINT "membership_plans_price_nonneg" CHECK ("price" >= 0);

ALTER TABLE "member_id_counters"
  ADD CONSTRAINT "member_id_counters_nonneg" CHECK ("last_number" >= 0);

ALTER TABLE "members"
  ADD CONSTRAINT "members_membership_dates_valid"
    CHECK ("membership_start_date" IS NULL OR "membership_expiry_date" IS NULL OR "membership_expiry_date" >= "membership_start_date");

-- Safely retire temporary TEST items without deleting records that may be referenced.
UPDATE "catalogue_items"
SET "active" = false,
    "updated_at" = CURRENT_TIMESTAMP
WHERE "name" LIKE 'TEST - %' AND "active" = true;

-- Seed initial approved plans & linked catalogue items safely (preserving any manual edits).
INSERT INTO "catalogue_items" ("id", "name", "description", "price", "gst_rate", "sac_code", "active", "created_at", "updated_at")
VALUES
  ('11111111-1111-4111-8111-111111111101'::uuid, 'Monthly',           '1 month gym membership',      4000.00::numeric(12,2),  0.00, '999723', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('11111111-1111-4111-8111-111111111102'::uuid, 'Quarterly',         '3 months gym membership',     10000.00::numeric(12,2), 0.00, '999723', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('11111111-1111-4111-8111-111111111103'::uuid, 'Half Yearly',       '6 months gym membership',     14000.00::numeric(12,2), 0.00, '999723', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('11111111-1111-4111-8111-111111111104'::uuid, 'Annual',            '12 months gym membership',    20000.00::numeric(12,2), 0.00, '999723', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('11111111-1111-4111-8111-111111111105'::uuid, 'Personal Training', 'Trainer-based variable plan', 0.00::numeric(12,2),     0.00, '999723', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "membership_plans" ("id", "plan_code", "name", "description", "duration_value", "duration_unit", "pricing_type", "price", "active", "display_order", "catalogue_item_id", "created_at", "updated_at")
SELECT s."plan_id", s."plan_code", s."name", s."description", s."duration_value", s."duration_unit", s."pricing_type", s."price", true, s."display_order", c."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (
  VALUES
    ('22222222-2222-4222-8222-222222222201'::uuid, 'MONTHLY',     'Monthly',           '1 month gym membership',      1, 'MONTHS'::"DurationUnit", 'FIXED'::"PricingType",    4000.00::numeric(12,2), 1),
    ('22222222-2222-4222-8222-222222222202'::uuid, 'QUARTERLY',   'Quarterly',         '3 months gym membership',     3, 'MONTHS'::"DurationUnit", 'FIXED'::"PricingType",   10000.00::numeric(12,2), 2),
    ('22222222-2222-4222-8222-222222222203'::uuid, 'HALF_YEARLY', 'Half Yearly',       '6 months gym membership',     6, 'MONTHS'::"DurationUnit", 'FIXED'::"PricingType",   14000.00::numeric(12,2), 3),
    ('22222222-2222-4222-8222-222222222204'::uuid, 'ANNUAL',      'Annual',            '12 months gym membership',    1, 'YEARS'::"DurationUnit",  'FIXED'::"PricingType",   20000.00::numeric(12,2), 4),
    ('22222222-2222-4222-8222-222222222205'::uuid, 'PT',          'Personal Training', 'Trainer-based variable plan', 1, 'MONTHS'::"DurationUnit", 'VARIABLE'::"PricingType",    0.00::numeric(12,2), 5)
) AS s("plan_id", "plan_code", "name", "description", "duration_value", "duration_unit", "pricing_type", "price", "display_order")
JOIN "catalogue_items" c ON c."name" = s."name"
ON CONFLICT ("plan_code") DO NOTHING;
