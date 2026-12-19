-- Additive migration: Admin authentication (admins, admin_sessions),
-- uploaded media assets (media_assets), and extended business/receipt design settings.
-- No existing receipt, item, logo, or counter rows are altered or deleted.

-- CreateEnum
CREATE TYPE "AdminRole" AS ENUM ('ADMIN');

-- CreateEnum
CREATE TYPE "AssetKind" AS ENUM ('LOGO', 'HEADER_IMAGE', 'RECEIPT_ASSET');

-- CreateTable
CREATE TABLE "admins" (
    "id" UUID NOT NULL,
    "username" VARCHAR(80) NOT NULL,
    "email" VARCHAR(160),
    "password_hash" VARCHAR(255) NOT NULL,
    "role" "AdminRole" NOT NULL DEFAULT 'ADMIN',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_sessions" (
    "id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "refresh_token_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_assets" (
    "id" UUID NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "kind" "AssetKind" NOT NULL,
    "content_type" VARCHAR(30) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_provider" VARCHAR(20) NOT NULL,
    "storage_key" VARCHAR(255) NOT NULL,
    "public_url" VARCHAR(500),
    "data" BYTEA,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_assets_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "gym_settings"
    ADD COLUMN "city" VARCHAR(80),
    ADD COLUMN "state" VARCHAR(80),
    ADD COLUMN "pin_code" VARCHAR(12),
    ADD COLUMN "email" VARCHAR(160),
    ADD COLUMN "header_text" VARCHAR(300),
    ADD COLUMN "logo_asset_id" UUID,
    ADD COLUMN "header_image_asset_id" UUID,
    ADD COLUMN "receipt_asset_id" UUID,
    ADD COLUMN "show_logo" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "receipt_heading" VARCHAR(120),
    ADD COLUMN "validity_label" VARCHAR(60) NOT NULL DEFAULT 'MEMBERSHIP VALID THRU',
    ADD COLUMN "thank_you_message" VARCHAR(300);

-- CreateIndex
CREATE UNIQUE INDEX "admins_username_key" ON "admins"("username");

-- CreateIndex
CREATE UNIQUE INDEX "admins_email_key" ON "admins"("email");

-- CreateIndex
CREATE UNIQUE INDEX "admin_sessions_refresh_token_hash_key" ON "admin_sessions"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "admin_sessions_admin_id_idx" ON "admin_sessions"("admin_id");

-- CreateIndex
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_key_key" ON "media_assets"("storage_key");

-- CreateIndex
CREATE INDEX "media_assets_sha256_kind_idx" ON "media_assets"("sha256", "kind");

-- AddForeignKey
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gym_settings" ADD CONSTRAINT "gym_settings_logo_asset_id_fkey" FOREIGN KEY ("logo_asset_id") REFERENCES "media_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gym_settings" ADD CONSTRAINT "gym_settings_header_image_asset_id_fkey" FOREIGN KEY ("header_image_asset_id") REFERENCES "media_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gym_settings" ADD CONSTRAINT "gym_settings_receipt_asset_id_fkey" FOREIGN KEY ("receipt_asset_id") REFERENCES "media_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Constraints
ALTER TABLE "media_assets"
    ADD CONSTRAINT "media_assets_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "media_assets_content_type" CHECK ("content_type" IN ('image/png', 'image/jpeg', 'image/webp')),
    ADD CONSTRAINT "media_assets_size" CHECK ("size_bytes" BETWEEN 1 AND 512000),
    ADD CONSTRAINT "media_assets_provider" CHECK ("storage_provider" IN ('postgres', 's3'));
