-- Databricks sign-in with OAuth (U2M) besides a personal token. For an OAuth
-- provider, secret_enc holds the current access token; the refresh token and
-- when the access token ends are kept beside it. expired_at: the Databricks
-- session ended and only a new sign-in brings it back.
ALTER TABLE model_provider
  ADD COLUMN auth text NOT NULL DEFAULT 'token' CHECK (auth IN ('token', 'oauth')),
  ADD COLUMN oauth_refresh_enc text,
  ADD COLUMN oauth_expires_at timestamptz,
  ADD COLUMN oauth_expired_at timestamptz,
  ADD CONSTRAINT model_provider_oauth CHECK (auth = 'token' OR (kind = 'databricks' AND oauth_refresh_enc IS NOT NULL));
