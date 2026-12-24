-- Switch authentication and new account creation to email + password without dropping
-- existing columns or modifying existing admin/staff records.
ALTER TABLE "admins" ALTER COLUMN "username" DROP NOT NULL;

-- Enforce case-insensitive email uniqueness across both ADMIN and STAFF accounts.
CREATE UNIQUE INDEX IF NOT EXISTS "admins_email_lower_key"
  ON "admins" (LOWER("email"))
  WHERE "email" IS NOT NULL;
