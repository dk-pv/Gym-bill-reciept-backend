-- Allow manual custom receipt line items that are not linked to a catalogue item.
-- Existing catalogue-backed receipt_items rows, FK RESTRICT integrity, and triggers stay intact.
ALTER TABLE "receipt_items" ALTER COLUMN "catalogue_item_id" DROP NOT NULL;
