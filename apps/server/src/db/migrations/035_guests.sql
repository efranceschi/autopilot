-- Guests: people an administrator invites who do not sign in through the
-- OIDC provider (it may open other doors). They enter with e-mail and a
-- password they choose themselves, through a one-time link the administrator
-- shares; a new link replaces a forgotten password. OIDC accounts never get a
-- password, and a guest's account is never linked to an OIDC identity.
ALTER TABLE users ADD COLUMN guest boolean NOT NULL DEFAULT false;
-- Old password hashes from before OIDC are not passwords anyone may use.
UPDATE users SET password_hash = NULL;

CREATE TABLE password_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One open link per person: a new one replaces the old.
CREATE UNIQUE INDEX password_links_open ON password_links(user_id) WHERE used_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON password_links TO autopilot_app;

-- An account removed for good leaves its server-wide audit entries without an
-- actor (the removal itself names the e-mail). One that acted in a project is
-- never removed: the route refuses it and offers deactivation instead.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_actor_user_id_fkey;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL;
