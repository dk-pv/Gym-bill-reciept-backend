-- Extend existing single auth table (admins) for ADMIN + STAFF roles,
-- add creator role/name snapshots on receipts, and add audit_logs.
-- Existing ADMIN user, credentials, receipts, members, and plans remain intact.

ALTER TYPE "AdminRole" ADD VALUE 'STAFF';

ALTER TABLE "admins"
  ADD COLUMN "full_name" VARCHAR(120),
  ADD COLUMN "mobile" VARCHAR(20),
  ADD COLUMN "last_login_at" TIMESTAMPTZ(3);

ALTER TABLE "receipts"
  ADD COLUMN "created_by_name" VARCHAR(120),
  ADD COLUMN "created_by_role" "AdminRole";

CREATE TABLE "audit_logs" (
  "id" UUID NOT NULL,
  "actor_id" UUID,
  "actor_name" VARCHAR(120),
  "actor_role" "AdminRole",
  "action" VARCHAR(60) NOT NULL,
  "target_type" VARCHAR(40),
  "target_id" VARCHAR(80),
  "summary" VARCHAR(300) NOT NULL,
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at" DESC);
CREATE INDEX "audit_logs_actor_id_created_at_idx" ON "audit_logs"("actor_id", "created_at" DESC);
CREATE INDEX "audit_logs_action_idx" ON "audit_logs"("action");

ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_actor_id_fkey"
  FOREIGN KEY ("actor_id") REFERENCES "admins"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
