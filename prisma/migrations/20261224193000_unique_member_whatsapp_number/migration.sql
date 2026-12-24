-- Enforce strict uniqueness of normalized member WhatsApp numbers at the database level
-- without modifying or deleting any existing member records.
-- Formatting variants such as "+91 7994336233", "+91-7994336233", "+917994336233",
-- "7994336233", "07994336233", and "917994336233" all normalize to "+917994336233",
-- while distinct country codes (e.g. "+9717994336233") remain separate.
CREATE UNIQUE INDEX "members_mobile_unique_normalized_key"
  ON "members" (
    (
      CASE
        WHEN regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g') ~ '^[6-9][0-9]{9}$'
          THEN '+91' || regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g')
        WHEN regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g') ~ '^0[6-9][0-9]{9}$'
          THEN '+91' || substr(regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g'), 2)
        WHEN regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g') ~ '^91[6-9][0-9]{9}$'
          THEN '+91' || substr(regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g'), 3)
        ELSE regexp_replace(btrim("mobile"), '[^0-9+]', '', 'g')
      END
    )
  )
  WHERE "mobile" IS NOT NULL AND btrim("mobile") <> '';
