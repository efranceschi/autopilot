-- Auto Pilot phase 1: identity, projects, machines, steps, audit.
-- The project is the unit of isolation: project-scoped tables carry project_id
-- and are filtered by RLS on current_setting('app.project_id').
-- Global tables (users, sessions, machines, pairing, audit) are not project-scoped;
-- the server reaches them only on behalf of a signed-in user or a paired machine.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE project_role AS ENUM ('product_owner', 'approver', 'developer', 'viewer');
CREATE TYPE step_state AS ENUM ('queued', 'dispatched', 'waiting', 'succeeded', 'failed', 'cancelled');

CREATE OR REPLACE FUNCTION app_project() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.project_id', true), '')::uuid $$;

-- ---- identity (global) ----------------------------------------------------
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  -- Server administrators create projects, pair machines, manage people and see the audit log.
  is_admin boolean NOT NULL DEFAULT false,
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

-- ---- projects --------------------------------------------------------------
CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);

CREATE TABLE project_memberships (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role project_role NOT NULL,
  PRIMARY KEY (project_id, user_id, role)
);
CREATE INDEX project_memberships_user ON project_memberships(user_id);

-- Invitations to a project, for people who have no account yet.
CREATE TABLE invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  email citext NOT NULL,
  roles project_role[] NOT NULL CHECK (cardinality(roles) BETWEEN 1 AND 4),
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- machines (global, managed by administrators) ---------------------------
CREATE TABLE machines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hostname text NOT NULL,
  public_key text NOT NULL,
  paired_by uuid REFERENCES users(id),
  paired_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_seen timestamptz,
  info jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE machine_projects (
  machine_id uuid NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (machine_id, project_id)
);
CREATE INDEX machine_projects_project ON machine_projects(project_id);

CREATE TABLE pairing_codes (
  code text PRIMARY KEY,
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- ---- steps -----------------------------------------------------------------
CREATE TABLE steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  machine_id uuid NOT NULL REFERENCES machines(id),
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
  UNIQUE (project_id, id)
);
CREATE INDEX steps_project ON steps(project_id, created_at DESC);
CREATE INDEX steps_machine_state ON steps(machine_id, state);

CREATE TABLE step_events (
  project_id uuid NOT NULL,
  step_id uuid NOT NULL,
  seq int NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (step_id, seq),
  FOREIGN KEY (project_id, step_id) REFERENCES steps(project_id, id) ON DELETE CASCADE
);

CREATE TABLE step_asks (
  project_id uuid NOT NULL,
  step_id uuid NOT NULL,
  ask_id text NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  answer jsonb,
  answered_by uuid REFERENCES users(id),
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (step_id, ask_id),
  FOREIGN KEY (project_id, step_id) REFERENCES steps(project_id, id) ON DELETE CASCADE
);

-- ---- audit (global; project_id is set when the action concerns a project) ------
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id),
  actor_machine_id uuid,
  action text NOT NULL,
  target text,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_at ON audit_log(at DESC);
CREATE INDEX audit_log_project_at ON audit_log(project_id, at DESC);

-- ---- row-level security ------------------------------------------------------
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON projects USING (id = app_project()) WITH CHECK (id = app_project());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_memberships','invites','steps','step_events','step_asks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY project_isolation ON %I USING (project_id = app_project()) WITH CHECK (project_id = app_project())', t);
  END LOOP;
END $$;

-- ---- cross-project lookups, as narrow SECURITY DEFINER functions -------------
-- Projects a user may see: all of them for an administrator, otherwise those with a role.
CREATE FUNCTION user_projects(p_user uuid)
RETURNS TABLE (id uuid, key text, name text, description text, created_at timestamptz, my_roles text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.key, p.name, p.description, p.created_at,
         coalesce(array_agg(pm.role::text ORDER BY pm.role) FILTER (WHERE pm.user_id IS NOT NULL), '{}'::text[])
    FROM projects p
    LEFT JOIN project_memberships pm ON pm.project_id = p.id AND pm.user_id = p_user
   WHERE p.archived_at IS NULL
   GROUP BY p.id
  HAVING count(pm.user_id) > 0 OR (SELECT is_admin FROM users WHERE users.id = p_user)
   ORDER BY p.name
$$;

-- Consumes a pairing code and registers a machine. Returns the machine id, or nothing.
CREATE FUNCTION pair_machine(p_code text, p_public_key text, p_hostname text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c pairing_codes; v uuid;
BEGIN
  UPDATE pairing_codes SET used_at = now()
   WHERE code = p_code AND used_at IS NULL AND expires_at > now()
   RETURNING * INTO c;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO machines(hostname, public_key, paired_by)
    VALUES (left(p_hostname, 255), p_public_key, c.created_by)
    RETURNING id INTO v;
  RETURN v;
END $$;

-- Steps queued for a machine, in every project it works for (the relay sends them on connect).
CREATE FUNCTION machine_queued_steps(p_machine uuid) RETURNS TABLE (id uuid, project_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT id, project_id FROM steps WHERE machine_id = p_machine AND state = 'queued' ORDER BY created_at $$;

-- The project of a step, only if the step is assigned to this machine.
CREATE FUNCTION machine_step_project(p_step uuid, p_machine uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT project_id FROM steps WHERE id = p_step AND machine_id = p_machine $$;

-- Accepts an invite by token hash (the invitee has no role in the project yet).
CREATE FUNCTION accept_invite(p_token_hash text, p_user uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE i invites; u users; r project_role;
BEGIN
  SELECT * INTO u FROM users WHERE id = p_user;
  UPDATE invites SET accepted_at = now()
   WHERE token_hash = p_token_hash AND accepted_at IS NULL AND expires_at > now() AND email = u.email
   RETURNING * INTO i;
  IF NOT FOUND THEN RETURN NULL; END IF;
  FOREACH r IN ARRAY i.roles LOOP
    INSERT INTO project_memberships(project_id, user_id, role) VALUES (i.project_id, p_user, r)
      ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN i.project_id;
END $$;

REVOKE ALL ON FUNCTION user_projects, pair_machine, machine_queued_steps, machine_step_project, accept_invite FROM PUBLIC;
