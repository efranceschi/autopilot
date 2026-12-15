-- The server's Claude credential is now only a long-lived subscription token
-- (`claude setup-token`). API keys and Workload Identity Federation are gone,
-- and with them the server's OIDC issuer keys. A credential saved the old way
-- is dropped: the page asks for the token again.
DELETE FROM anthropic_credential;
ALTER TABLE anthropic_credential
  DROP CONSTRAINT IF EXISTS anthropic_credential_check,
  DROP CONSTRAINT IF EXISTS anthropic_credential_check1,
  DROP COLUMN kind,
  DROP COLUMN api_key_enc,
  DROP COLUMN api_key_hint,
  DROP COLUMN wif,
  ADD COLUMN oauth_token_enc text NOT NULL,
  ADD COLUMN oauth_token_hint text NOT NULL;
DROP TABLE oidc_issuer_keys;
