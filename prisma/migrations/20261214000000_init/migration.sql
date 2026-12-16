-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "gym_billing";

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER');

-- CreateEnum
CREATE TYPE "ReceiptStatus" AS ENUM ('ISSUED', 'VOID');

-- CreateTable
CREATE TABLE "gym_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "business_name" VARCHAR(120) NOT NULL,
    "address" VARCHAR(500) NOT NULL,
    "phone" VARCHAR(20),
    "logo_sha256" CHAR(64),
    "receipt_prefix" VARCHAR(4) NOT NULL,
    "receipt_footer" VARCHAR(300),
    "gst_enabled" BOOLEAN NOT NULL DEFAULT false,
    "gstin" CHAR(15),
    "gst_legal_name" VARCHAR(120),
    "prices_include_gst" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gym_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logos" (
    "sha256" CHAR(64) NOT NULL,
    "content_type" VARCHAR(20) NOT NULL,
    "data" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logos_pkey" PRIMARY KEY ("sha256")
);

-- CreateTable
CREATE TABLE "catalogue_items" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(300),
    "price" DECIMAL(12,2) NOT NULL,
    "gst_rate" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "sac_code" VARCHAR(8),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "catalogue_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipt_counters" (
    "prefix" VARCHAR(4) NOT NULL,
    "financial_year" CHAR(5) NOT NULL,
    "last_number" INTEGER NOT NULL,

    CONSTRAINT "receipt_counters_pkey" PRIMARY KEY ("prefix","financial_year")
);

-- CreateTable
CREATE TABLE "receipts" (
    "id" UUID NOT NULL,
    "receipt_number" VARCHAR(20) NOT NULL,
    "financial_year" CHAR(5) NOT NULL,
    "status" "ReceiptStatus" NOT NULL DEFAULT 'ISSUED',
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "member_name" VARCHAR(120) NOT NULL,
    "member_code" VARCHAR(40),
    "member_phone" VARCHAR(15),
    "membership_type" VARCHAR(60),
    "membership_start" DATE,
    "membership_end" DATE,
    "subtotal" DECIMAL(12,2) NOT NULL,
    "discount" DECIMAL(12,2) NOT NULL,
    "taxable_amount" DECIMAL(12,2) NOT NULL,
    "cgst_amount" DECIMAL(12,2) NOT NULL,
    "sgst_amount" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "payment_method" "PaymentMethod" NOT NULL,
    "amount_received" DECIMAL(12,2) NOT NULL,
    "change_due" DECIMAL(12,2) NOT NULL,
    "gst_applied" BOOLEAN NOT NULL,
    "prices_include_gst" BOOLEAN NOT NULL,
    "issuer" JSONB NOT NULL,
    "notes" VARCHAR(300),
    "idempotency_key" VARCHAR(100) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "voided_at" TIMESTAMPTZ(3),
    "void_reason" VARCHAR(300),
    "reissued_from_id" UUID,

    CONSTRAINT "receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipt_items" (
    "id" UUID NOT NULL,
    "receipt_id" UUID NOT NULL,
    "line_no" SMALLINT NOT NULL,
    "catalogue_item_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "sac_code" VARCHAR(8),
    "unit_price" DECIMAL(12,2) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "discount" DECIMAL(12,2) NOT NULL,
    "gst_rate" DECIMAL(5,2) NOT NULL,
    "taxable_value" DECIMAL(12,2) NOT NULL,
    "cgst_amount" DECIMAL(12,2) NOT NULL,
    "sgst_amount" DECIMAL(12,2) NOT NULL,
    "line_total" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "receipt_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "catalogue_items_name_key" ON "catalogue_items"("name");

-- CreateIndex
CREATE UNIQUE INDEX "receipts_receipt_number_key" ON "receipts"("receipt_number");

-- CreateIndex
CREATE UNIQUE INDEX "receipts_idempotency_key_key" ON "receipts"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "receipts_reissued_from_id_key" ON "receipts"("reissued_from_id");

-- CreateIndex
CREATE INDEX "receipts_issued_at_idx" ON "receipts"("issued_at" DESC);

-- CreateIndex
CREATE INDEX "receipts_member_phone_idx" ON "receipts"("member_phone");

-- CreateIndex
CREATE INDEX "receipts_member_code_idx" ON "receipts"("member_code");

-- CreateIndex
CREATE INDEX "receipt_items_catalogue_item_id_idx" ON "receipt_items"("catalogue_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_items_receipt_id_line_no_key" ON "receipt_items"("receipt_id", "line_no");

-- AddForeignKey
ALTER TABLE "gym_settings" ADD CONSTRAINT "gym_settings_logo_sha256_fkey" FOREIGN KEY ("logo_sha256") REFERENCES "logos"("sha256") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_reissued_from_id_fkey" FOREIGN KEY ("reissued_from_id") REFERENCES "receipts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_items" ADD CONSTRAINT "receipt_items_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_items" ADD CONSTRAINT "receipt_items_catalogue_item_id_fkey" FOREIGN KEY ("catalogue_item_id") REFERENCES "catalogue_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ---------------------------------------------------------------------------
-- Hand-written: integrity rules Prisma's schema language cannot express.
-- ---------------------------------------------------------------------------

ALTER TABLE "gym_settings"
  ADD CONSTRAINT "gym_settings_singleton" CHECK ("id" = 1),
  ADD CONSTRAINT "gym_settings_prefix_format" CHECK ("receipt_prefix" ~ '^[A-Z0-9]{1,4}$'),
  ADD CONSTRAINT "gym_settings_gst_details" CHECK (NOT "gst_enabled" OR ("gstin" IS NOT NULL AND "gst_legal_name" IS NOT NULL));

ALTER TABLE "logos"
  ADD CONSTRAINT "logos_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "logos_content_type" CHECK ("content_type" IN ('image/png', 'image/jpeg')),
  ADD CONSTRAINT "logos_size" CHECK (octet_length("data") BETWEEN 1 AND 204800);

ALTER TABLE "catalogue_items"
  ADD CONSTRAINT "catalogue_items_price_nonneg" CHECK ("price" >= 0),
  ADD CONSTRAINT "catalogue_items_gst_rate_range" CHECK ("gst_rate" >= 0 AND "gst_rate" <= 100);

ALTER TABLE "receipt_counters"
  ADD CONSTRAINT "receipt_counters_positive" CHECK ("last_number" > 0);

ALTER TABLE "receipts"
  ADD CONSTRAINT "receipts_amounts_valid" CHECK (
    "subtotal" >= 0 AND "discount" >= 0 AND "discount" <= "subtotal"
    AND "taxable_amount" >= 0 AND "cgst_amount" >= 0 AND "sgst_amount" >= 0 AND "total" >= 0
    AND "amount_received" >= "total" AND "change_due" = "amount_received" - "total"),
  ADD CONSTRAINT "receipts_void_consistent" CHECK (("status" = 'VOID') = ("voided_at" IS NOT NULL)),
  ADD CONSTRAINT "receipts_membership_dates" CHECK ("membership_start" IS NULL OR "membership_end" IS NULL OR "membership_end" >= "membership_start"),
  ADD CONSTRAINT "receipts_not_self_reissue" CHECK ("reissued_from_id" <> "id");

ALTER TABLE "receipt_items"
  ADD CONSTRAINT "receipt_items_values_valid" CHECK (
    "quantity" > 0 AND "unit_price" >= 0 AND "amount" >= 0 AND "discount" >= 0 AND "discount" <= "amount"
    AND "taxable_value" >= 0 AND "cgst_amount" >= 0 AND "sgst_amount" >= 0 AND "line_total" >= 0);

-- Issued receipts are permanent: no DELETE or TRUNCATE, line items never change,
-- and a receipt can only move ISSUED -> VOID. Corrections are void + reissue.
-- Logos are permanent too, because issued receipts refer to them by hash.
CREATE FUNCTION "receipts_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_TABLE_NAME IN ('receipt_items', 'logos') THEN
    RAISE EXCEPTION '% rows cannot be changed', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."status" = 'VOID'
     OR (to_jsonb(NEW) - ARRAY['status', 'voided_at', 'void_reason'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'voided_at', 'void_reason']) THEN
    RAISE EXCEPTION 'only voiding an issued receipt is allowed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "receipts_immutable_row" BEFORE UPDATE OR DELETE ON "receipts"
  FOR EACH ROW EXECUTE FUNCTION "receipts_immutable"();
CREATE TRIGGER "receipts_immutable_truncate" BEFORE TRUNCATE ON "receipts"
  FOR EACH STATEMENT EXECUTE FUNCTION "receipts_immutable"();
CREATE TRIGGER "receipt_items_immutable_row" BEFORE UPDATE OR DELETE ON "receipt_items"
  FOR EACH ROW EXECUTE FUNCTION "receipts_immutable"();
CREATE TRIGGER "receipt_items_immutable_truncate" BEFORE TRUNCATE ON "receipt_items"
  FOR EACH STATEMENT EXECUTE FUNCTION "receipts_immutable"();
CREATE TRIGGER "logos_immutable_row" BEFORE UPDATE OR DELETE ON "logos"
  FOR EACH ROW EXECUTE FUNCTION "receipts_immutable"();
CREATE TRIGGER "logos_immutable_truncate" BEFORE TRUNCATE ON "logos"
  FOR EACH STATEMENT EXECUTE FUNCTION "receipts_immutable"();
