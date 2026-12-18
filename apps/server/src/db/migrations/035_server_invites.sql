-- Invitations to the server itself, made by administrators: a one-time link
-- for one e-mail. The person still signs in through the OIDC provider, but the
-- link lets them create their account even when sign-up is closed or their
-- e-mail's domain is not on the allowed list.
CREATE TABLE server_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL,
  name text NOT NULL,
  is_admin boolean NOT NULL DEFAULT false,
  token_hash text NOT NULL UNIQUE,
  invited_by uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One open invitation per e-mail: a new link replaces the old one.
CREATE UNIQUE INDEX server_invites_open_email ON server_invites(email) WHERE accepted_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON server_invites TO autopilot_app;
