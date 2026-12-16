-- Phase 1 final (BAR N BOX): Google Sheets history outbox, a stricter void rule, and the
-- business details printed on every receipt. Additive only: no DROP, DELETE or TRUNCATE.
-- Like the init migration it uses unqualified names: apply it ONLY with
-- `npm run db:migrate:deploy`, which targets the "gym_billing" schema.

-- CreateEnum
CREATE TYPE "SheetSyncStatus" AS ENUM ('PENDING', 'SYNCED', 'FAILED');

-- CreateTable
CREATE TABLE "sheet_sync" (
    "receipt_id" UUID NOT NULL,
    "status" "SheetSyncStatus" NOT NULL DEFAULT 'PENDING',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(500),
    "synced_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sheet_sync_pkey" PRIMARY KEY ("receipt_id")
);

-- CreateIndex
CREATE INDEX "sheet_sync_status_next_attempt_at_idx" ON "sheet_sync"("status", "next_attempt_at");

-- AddForeignKey
ALTER TABLE "sheet_sync" ADD CONSTRAINT "sheet_sync_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written.
-- ---------------------------------------------------------------------------

ALTER TABLE "sheet_sync"
  ADD CONSTRAINT "sheet_sync_counters_valid" CHECK ("revision" > 0 AND "attempts" >= 0),
  ADD CONSTRAINT "sheet_sync_synced_consistent" CHECK (("status" = 'SYNCED') = ("synced_at" IS NOT NULL));

-- A void reason exists exactly when the receipt is void, so an issued receipt's
-- void_reason can no longer be written on its own (the trigger allows that column to change).
ALTER TABLE "receipts"
  ADD CONSTRAINT "receipts_void_reason_consistent" CHECK (("status" = 'VOID') = ("void_reason" IS NOT NULL));

-- The BAR N BOX details from the client's reference receipt. Receipts copy them at issue
-- time; there is deliberately no screen to edit them (one locked template).
INSERT INTO "gym_settings" ("id", "business_name", "address", "phone", "receipt_prefix", "receipt_footer", "gst_enabled", "prices_include_gst", "updated_at")
VALUES (
  1,
  'BAR N BOX',
  E'506, Cyclekaravattam, Meyyanur,\nSalem, Tamil Nadu - 636004.',
  '(+91) 96457 84580',
  'BNB',
  E'KEEP PUSHING YOUR LIMITS!\nwww.barnbox.com',
  false,
  true,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("id") DO NOTHING;
