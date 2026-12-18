-- Organizations go away: each person uses their own Claude subscription.
--
-- The credential moves from the organization to a user: the organization's
-- token goes to its first administrator (Edubas → its creator). Every step
-- records who pays for it (steps.created_by); a task a person asked for
-- remembers them (tasks.requested_by), so the work they asked for runs on
-- their subscription even when it starts later. The project's creator becomes
-- its owner: they may do everything in it, including giving access.
-- An organization's administrators keep their access to its projects as
-- members who may act (role manager).

-- ---- credential per user --------------------------------------------------
ALTER TABLE anthropic_credential ADD COLUMN user_id uuid REFERENCES users(id) ON DELETE CASCADE;

UPDATE anthropic_credential ac
   SET user_id = coalesce(
         (SELECT oa.user_id FROM organization_admins oa JOIN users u ON u.id = oa.user_id
           WHERE oa.organization_id = ac.organization_id ORDER BY (u.id = o.created_by) DESC, oa.added_at LIMIT 1),
         o.created_by)
  FROM organizations o
 WHERE o.id = ac.organization_id;

-- One token per person: when two organizations land on the same one, the oldest organization's stays.
DELETE FROM anthropic_credential ac
 WHERE ac.user_id IS NULL
    OR EXISTS (SELECT 1 FROM anthropic_credential other JOIN organizations oo ON oo.id = other.organization_id
                JOIN organizations mine ON mine.id = ac.organization_id
                WHERE other.user_id = ac.user_id AND other.organization_id <> ac.organization_id
                  AND (oo.created_at, oo.id) < (mine.created_at, mine.id));

ALTER TABLE anthropic_credential DROP CONSTRAINT anthropic_credential_pkey;
ALTER TABLE anthropic_credential DROP COLUMN organization_id;
ALTER TABLE anthropic_credential ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE anthropic_credential ADD PRIMARY KEY (user_id);

-- "Retomar sozinho" is each person's choice now, for the steps their subscription pays.
ALTER TABLE users ADD COLUMN plan_auto_resume boolean NOT NULL DEFAULT true;
UPDATE users u SET plan_auto_resume = false
 WHERE EXISTS (SELECT 1 FROM organizations o JOIN organization_admins oa ON oa.organization_id = o.id
                WHERE oa.user_id = u.id AND NOT o.plan_auto_resume);

-- ---- who pays ----------------------------------------------------------------
-- The person a task was asked by (a request to Claude, an adjustment, an issue, a retry): its steps use their subscription.
ALTER TABLE tasks ADD COLUMN requested_by uuid REFERENCES users(id) ON DELETE SET NULL;
UPDATE tasks t SET requested_by = i.reported_by FROM issues i WHERE i.task_id = t.id AND i.reported_by IS NOT NULL;
CREATE INDEX steps_project_payer ON steps(project_id, created_at DESC) WHERE created_by IS NOT NULL;

-- ---- access without organizations ----------------------------------------
INSERT INTO project_memberships(project_id, user_id, role)
SELECT p.id, oa.user_id, 'manager'
  FROM projects p JOIN organization_admins oa ON oa.organization_id = p.organization_id
ON CONFLICT DO NOTHING;

DROP FUNCTION project_organization(uuid);
DROP FUNCTION user_projects(uuid);
ALTER TABLE projects DROP COLUMN organization_id;
DROP TABLE organization_admins;
DROP TABLE organizations;

-- Projects a user may see: all of them for a server administrator, the ones
-- they created, otherwise those with a role. `owner`: they created it (may do
-- everything in it); `claude_ready`: this person has their own Claude token.
CREATE FUNCTION user_projects(p_user uuid)
RETURNS TABLE (id uuid, key text, name text, description text, created_at timestamptz, my_roles text[],
               owner boolean, claude_ready boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.key, p.name, p.description, p.created_at,
         coalesce(array_agg(pm.role::text ORDER BY pm.role) FILTER (WHERE pm.user_id IS NOT NULL), '{}'::text[]),
         p.created_by = p_user,
         EXISTS (SELECT 1 FROM anthropic_credential ac WHERE ac.user_id = p_user)
    FROM projects p
    LEFT JOIN project_memberships pm ON pm.project_id = p.id AND pm.user_id = p_user
   WHERE p.archived_at IS NULL
   GROUP BY p.id
  HAVING count(pm.user_id) > 0
      OR p.created_by = p_user
      OR (SELECT is_admin FROM users WHERE users.id = p_user)
   ORDER BY p.name
$$;

-- Who pays for a project's next automatic step when no person's action caused it:
-- whoever caused its latest step, else its owner.
CREATE FUNCTION project_payer(p_project uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(
    (SELECT s.created_by FROM steps s WHERE s.project_id = p_project AND s.created_by IS NOT NULL ORDER BY s.created_at DESC LIMIT 1),
    (SELECT p.created_by FROM projects p WHERE p.id = p_project))
$$;

REVOKE ALL ON FUNCTION user_projects, project_payer FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_projects, project_payer TO autopilot_app;
