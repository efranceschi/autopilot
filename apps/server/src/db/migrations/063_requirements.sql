-- The least a request must say before it is built (requirements.ts).
-- requirements: [{area, how, text}], what the person said or confirmed; null while something is missing.
-- missing: {settled, missing}, what the analyst found when something is missing; null until it looked.
ALTER TABLE issues ADD COLUMN requirements jsonb, ADD COLUMN missing jsonb;
-- What was already asked for goes on as it was.
UPDATE issues SET requirements = '[]';
CREATE INDEX issues_unchecked ON issues(project_id) WHERE requirements IS NULL;

-- Requests with questions for a person, in the projects this one takes part in (the notification bell).
CREATE FUNCTION user_open_requirements(p_user uuid)
RETURNS TABLE (project_id uuid, issue_id uuid, key text, title text, reported_by uuid, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.project_id, i.id, i.key, i.title, i.reported_by, (i.missing->>'at')::timestamptz
    FROM user_projects(p_user) up JOIN issues i ON i.project_id = up.id
   WHERE i.requirements IS NULL AND i.missing IS NOT NULL AND i.status IN ('open', 'done')
   ORDER BY i.seq LIMIT 50
$$;

-- Projects with a request the analyst still has to look at.
CREATE FUNCTION projects_to_check_requirements() RETURNS TABLE (project_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT i.project_id FROM issues i
   WHERE i.requirements IS NULL AND i.missing IS NULL
     AND ((i.status = 'open' AND i.class <> 'expedite') OR (i.status = 'done' AND i.class = 'expedite'))
$$;
REVOKE ALL ON FUNCTION user_open_requirements, projects_to_check_requirements FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_open_requirements, projects_to_check_requirements TO autopilot_app;
