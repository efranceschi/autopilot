-- Organizations: every project belongs to one, and the Claude credential is
-- per organization. Only server administrators create organizations; there is
-- no default one. An organization's administrators manage its credential, its
-- projects and who has access to them.
--
-- A server that already has projects or a saved token gets the organization
-- "Edubas", which takes all of them.

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name citext NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_admins (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by uuid REFERENCES users(id) ON DELETE SET NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX organization_admins_user ON organization_admins(user_id);

-- "Pode executar ações": every action in the project. Granted by the organization's administrators.
ALTER TYPE project_role ADD VALUE IF NOT EXISTS 'manager';

ALTER TABLE projects ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
ALTER TABLE anthropic_credential ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE;

DO $$
DECLARE org uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM projects) OR EXISTS (SELECT 1 FROM anthropic_credential) THEN
    INSERT INTO organizations(name, created_by)
      VALUES ('Edubas', (SELECT id FROM users WHERE is_admin ORDER BY created_at LIMIT 1))
      RETURNING id INTO org;
    INSERT INTO organization_admins(organization_id, user_id)
      SELECT org, created_by FROM organizations WHERE id = org AND created_by IS NOT NULL;
    UPDATE projects SET organization_id = org;
    UPDATE anthropic_credential SET organization_id = org;
  END IF;
END $$;

ALTER TABLE projects ALTER COLUMN organization_id SET NOT NULL;
CREATE INDEX projects_organization ON projects(organization_id);

-- One credential per organization (it was one for the whole server).
ALTER TABLE anthropic_credential DROP CONSTRAINT anthropic_credential_pkey;
ALTER TABLE anthropic_credential DROP COLUMN id;
ALTER TABLE anthropic_credential ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE anthropic_credential ADD PRIMARY KEY (organization_id);

-- The organization a project belongs to, for code that runs outside the project's scope.
CREATE FUNCTION project_organization(p_project uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT organization_id FROM projects WHERE id = p_project $$;

-- Projects a user may see: all of them for a server administrator, all of an
-- organization's for its administrators, otherwise those with a role.
DROP FUNCTION user_projects(uuid);
CREATE FUNCTION user_projects(p_user uuid)
RETURNS TABLE (id uuid, key text, name text, description text, created_at timestamptz, my_roles text[],
               organization_id uuid, organization_name text, org_admin boolean, claude_ready boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.key, p.name, p.description, p.created_at,
         coalesce(array_agg(pm.role::text ORDER BY pm.role) FILTER (WHERE pm.user_id IS NOT NULL), '{}'::text[]),
         o.id, o.name::text,
         EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = p_user),
         EXISTS (SELECT 1 FROM anthropic_credential ac WHERE ac.organization_id = o.id)
    FROM projects p
    JOIN organizations o ON o.id = p.organization_id
    LEFT JOIN project_memberships pm ON pm.project_id = p.id AND pm.user_id = p_user
   WHERE p.archived_at IS NULL
   GROUP BY p.id, o.id
  HAVING count(pm.user_id) > 0
      OR (SELECT is_admin FROM users WHERE users.id = p_user)
      OR EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = p_user)
   ORDER BY p.name
$$;

REVOKE ALL ON FUNCTION user_projects, project_organization FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_projects, project_organization TO autopilot_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON organizations, organization_admins TO autopilot_app;
