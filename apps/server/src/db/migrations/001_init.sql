-- Auto Pilot phase 1: identity, organizations, projects, machines, steps, audit.
-- Org-scoped tables carry org_id and are filtered by RLS on current_setting('app.org_id').
-- Global identity tables (users, sessions) are not org-scoped.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE org_role AS ENUM ('owner', 'admin', 'member');
CREATE TYPE project_role AS ENUM ('product_owner', 'approver', 'developer', 'viewer');
CREATE TYPE step_state AS ENUM ('queued', 'dispatched', 'waiting', 'succeeded', 'failed', 'cancelled');

CREATE OR REPLACE FUNCTION app_org() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

-- ---- identity (global) ----------------------------------------------------
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ip text,
  user_agent text
);
CREATE INDEX sessions_user ON sessions(user_id);

-- ---- organizations -----------------------------------------------------------
CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE org_memberships (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role org_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX org_memberships_user ON org_memberships(user_id);

CREATE TABLE invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email citext NOT NULL,
  org_role org_role NOT NULL DEFAULT 'member',
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- projects --------------------------------------------------------------
CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, key),
  UNIQUE (org_id, id)
);

CREATE TABLE project_memberships (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role project_role NOT NULL,
  PRIMARY KEY (project_id, user_id, role),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);
CREATE INDEX project_memberships_user ON project_memberships(user_id);

-- ---- machines --------------------------------------------------------------
CREATE TABLE machines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  hostname text NOT NULL,
  public_key text NOT NULL,
  paired_by uuid REFERENCES users(id),
  paired_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_seen timestamptz,
  info jsonb NOT NULL DEFAULT '{}',
  UNIQUE (org_id, id)
);

CREATE TABLE machine_projects (
  org_id uuid NOT NULL,
  machine_id uuid NOT NULL,
  project_id uuid NOT NULL,
  PRIMARY KEY (machine_id, project_id),
  FOREIGN KEY (org_id, machine_id) REFERENCES machines(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE pairing_codes (
  code text PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- ---- steps -----------------------------------------------------------------
CREATE TABLE steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  machine_id uuid NOT NULL,
  type text NOT NULL,
  attempt int NOT NULL DEFAULT 1,
  input jsonb NOT NULL DEFAULT '{}',
  state step_state NOT NULL DEFAULT 'queued',
  output jsonb,
  error text,
  usage jsonb,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, machine_id) REFERENCES machines(org_id, id)
);
CREATE INDEX steps_project ON steps(project_id, created_at DESC);
CREATE INDEX steps_machine_state ON steps(machine_id, state);

CREATE TABLE step_events (
  org_id uuid NOT NULL,
  step_id uuid NOT NULL,
  seq int NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (step_id, seq),
  FOREIGN KEY (org_id, step_id) REFERENCES steps(org_id, id) ON DELETE CASCADE
);

CREATE TABLE step_asks (
  org_id uuid NOT NULL,
  step_id uuid NOT NULL,
  ask_id text NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  answer jsonb,
  answered_by uuid REFERENCES users(id),
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (step_id, ask_id),
  FOREIGN KEY (org_id, step_id) REFERENCES steps(org_id, id) ON DELETE CASCADE
);

-- ---- audit -----------------------------------------------------------------
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id),
  actor_machine_id uuid,
  action text NOT NULL,
  target text,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_org_at ON audit_log(org_id, at DESC);

-- ---- row-level security ------------------------------------------------------
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON organizations USING (id = app_org()) WITH CHECK (id = app_org());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['org_memberships','invites','projects','project_memberships','machines',
                           'machine_projects','pairing_codes','steps','step_events','step_asks','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY org_isolation ON %I USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
  END LOOP;
END $$;

-- ---- cross-org lookups, as narrow SECURITY DEFINER functions -----------------
-- Organizations a user belongs to (for the org picker and for request authorization).
CREATE FUNCTION user_orgs(p_user uuid) RETURNS TABLE (org_id uuid, name text, role org_role)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT o.id, o.name, m.role FROM org_memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = p_user ORDER BY o.name $$;

-- Creates an organization with its first owner (signup).
CREATE FUNCTION create_org(p_name text, p_owner uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO organizations(name) VALUES (p_name) RETURNING id INTO v;
  INSERT INTO org_memberships(org_id, user_id, role) VALUES (v, p_owner, 'owner');
  RETURN v;
END $$;

-- Consumes a pairing code and registers a machine. Returns the machine id and org, or nothing.
CREATE FUNCTION pair_machine(p_code text, p_public_key text, p_hostname text)
RETURNS TABLE (machine_id uuid, org_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c pairing_codes;
BEGIN
  UPDATE pairing_codes SET used_at = now()
   WHERE code = p_code AND used_at IS NULL AND expires_at > now()
   RETURNING * INTO c;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY INSERT INTO machines(org_id, hostname, public_key, paired_by)
    VALUES (c.org_id, left(p_hostname, 255), p_public_key, c.created_by)
    RETURNING machines.id, machines.org_id;
END $$;

-- What the relay needs to authenticate a connecting machine.
CREATE FUNCTION machine_identity(p_machine uuid) RETURNS TABLE (org_id uuid, public_key text, revoked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT org_id, public_key, revoked_at IS NOT NULL FROM machines WHERE id = p_machine $$;

-- Invite lookup by token hash (the invitee is not a member yet).
CREATE FUNCTION accept_invite(p_token_hash text, p_user uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE i invites; u users;
BEGIN
  SELECT * INTO u FROM users WHERE id = p_user;
  UPDATE invites SET accepted_at = now()
   WHERE token_hash = p_token_hash AND accepted_at IS NULL AND expires_at > now() AND email = u.email
   RETURNING * INTO i;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO org_memberships(org_id, user_id, role) VALUES (i.org_id, p_user, i.org_role)
    ON CONFLICT (org_id, user_id) DO NOTHING;
  RETURN i.org_id;
END $$;

REVOKE ALL ON FUNCTION user_orgs, create_org, pair_machine, machine_identity, accept_invite FROM PUBLIC;
