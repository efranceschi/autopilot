-- Removed machines leave the list but stay in the database, because past steps
-- and the audit log point to them. A removed machine is also revoked.
ALTER TABLE machines ADD COLUMN removed_at timestamptz;
