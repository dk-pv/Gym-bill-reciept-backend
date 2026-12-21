-- Record which authenticated admin created a receipt (additive, nullable for historical/front-desk rows).
ALTER TABLE "gym_billing"."receipts"
  ADD COLUMN IF NOT EXISTS "created_by_admin_id" UUID,
  ADD COLUMN IF NOT EXISTS "created_by_username" VARCHAR(80);

CREATE INDEX IF NOT EXISTS "receipts_created_by_admin_id_idx"
  ON "gym_billing"."receipts"("created_by_admin_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'receipts_created_by_admin_id_fkey'
  ) THEN
    ALTER TABLE "gym_billing"."receipts"
      ADD CONSTRAINT "receipts_created_by_admin_id_fkey"
      FOREIGN KEY ("created_by_admin_id")
      REFERENCES "gym_billing"."admins"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
