-- The one credential the server's Claude runs use to reach the Anthropic API.
-- Secrets are encrypted by the server (AES-256-GCM, key outside the database).
CREATE TABLE anthropic_credential (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  kind text NOT NULL CHECK (kind IN ('api_key', 'wif')),
  -- kind = 'api_key'
  api_key_enc text,
  api_key_hint text,
  -- kind = 'wif': organizationId, federationRuleId, workspaceId?, serviceAccountId?
  wif jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'api_key' OR api_key_enc IS NOT NULL),
  CHECK (kind <> 'wif' OR wif IS NOT NULL)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON anthropic_credential TO autopilot_app;

-- Keys the server signs its identity tokens with, as an OIDC issuer for
-- Workload Identity Federation. Retired keys stay published for a while.
CREATE TABLE oidc_issuer_keys (
  kid text PRIMARY KEY,
  private_key_enc text NOT NULL,
  public_jwk jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);
GRANT SELECT, INSERT, UPDATE, DELETE ON oidc_issuer_keys TO autopilot_app;
