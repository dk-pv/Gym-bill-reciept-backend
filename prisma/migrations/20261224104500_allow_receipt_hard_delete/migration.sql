-- Allow explicit, transactional ADMIN hard deletes of receipts and their line items
-- only when the backend sets the transaction-local setting `gym_billing.allow_receipt_delete = 'on'`.
-- Direct/accidental DELETE, TRUNCATE, logo mutations, and financial field edits stay blocked.
CREATE OR REPLACE FUNCTION "receipts_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allow_delete boolean := COALESCE(current_setting('gym_billing.allow_receipt_delete', true), '') = 'on';
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME IN ('receipts', 'receipt_items') AND allow_delete THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_TABLE_NAME IN ('receipt_items', 'logos') THEN
    RAISE EXCEPTION '% rows cannot be changed', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF allow_delete
     AND OLD."reissued_from_id" IS NOT NULL
     AND NEW."reissued_from_id" IS NULL
     AND (to_jsonb(NEW) - ARRAY['reissued_from_id'])
         IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['reissued_from_id']) THEN
    RETURN NEW;
  END IF;
  IF OLD."status" = 'VOID'
     OR (to_jsonb(NEW) - ARRAY['status', 'voided_at', 'void_reason'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'voided_at', 'void_reason']) THEN
    RAISE EXCEPTION 'only voiding an issued receipt is allowed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
