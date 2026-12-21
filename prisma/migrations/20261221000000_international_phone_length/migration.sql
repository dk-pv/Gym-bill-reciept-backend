-- Widen phone columns from VARCHAR(15) to VARCHAR(20) so formatted international
-- phone numbers (e.g. "+91 9876543210", "+971 501234567", up to 15 E.164 digits
-- plus "+" and a space) fit without truncating or rewriting existing data.
ALTER TABLE "members" ALTER COLUMN "mobile" TYPE VARCHAR(20);
ALTER TABLE "receipts" ALTER COLUMN "member_phone" TYPE VARCHAR(20);
