-- Additive migration: Dynamic payment method details (card_type, card_last_four, upi_id, show_payment_details)
-- No existing receipt rows or columns are modified or removed.

-- CreateEnum
CREATE TYPE "CardType" AS ENUM ('VISA', 'MASTERCARD', 'RUPAY', 'AMEX', 'OTHER');

-- AlterTable
ALTER TABLE "receipts"
    ADD COLUMN "card_type" "CardType",
    ADD COLUMN "card_last_four" CHAR(4),
    ADD COLUMN "upi_id" VARCHAR(100),
    ADD COLUMN "show_payment_details" BOOLEAN NOT NULL DEFAULT true;

-- Integrity checks safe for any pre-existing historical rows
ALTER TABLE "receipts"
    ADD CONSTRAINT "receipts_card_last_four_digits" CHECK ("card_last_four" IS NULL OR "card_last_four" ~ '^[0-9]{4}$'),
    ADD CONSTRAINT "receipts_card_only_fields" CHECK ("payment_method" = 'CARD' OR ("card_type" IS NULL AND "card_last_four" IS NULL)),
    ADD CONSTRAINT "receipts_upi_only_fields" CHECK ("payment_method" = 'UPI' OR "upi_id" IS NULL);
