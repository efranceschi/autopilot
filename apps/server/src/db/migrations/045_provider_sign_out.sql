-- The person left their Databricks sign-in on purpose (Sair): the tokens are
-- wiped, oauth_expired_at is set as for an ended session, and this says why.
ALTER TABLE model_provider ADD COLUMN oauth_signed_out_at timestamptz;
