-- A release starts only when a person says so: until then it is being planned and takes new items.
-- Only a hotfix, which is one urgent fix, starts by itself.
ALTER TABLE releases ADD COLUMN start_confirmed_at timestamptz;
ALTER TABLE releases ADD COLUMN awaiting_since timestamptz;

-- What already started was confirmed by the way things worked then.
UPDATE releases SET start_confirmed_at = coalesce(started_at, now()) WHERE status <> 'planned';

-- Finished projects with a release planned on the board wait for its start, like any other.
UPDATE releases r SET awaiting_since = now()
  FROM projects p
 WHERE p.id = r.project_id AND p.engine = 'done' AND r.status = 'planned' AND r.kind <> 'hotfix'
   AND r.seq = (SELECT min(x.seq) FROM releases x JOIN milestones m ON m.release_id = x.id JOIN tasks t ON t.milestone_id = m.id
                 WHERE x.project_id = p.id AND x.status = 'planned' AND x.kind <> 'hotfix');
UPDATE projects p SET engine = 'waiting', phase = 'planning', engine_note = 'Aguardando: começar a release R' || r.seq
  FROM releases r WHERE r.project_id = p.id AND r.awaiting_since IS NOT NULL;

-- The release each of a person's projects waits for them to start, for the bell and the Painel.
CREATE FUNCTION user_awaiting_releases(p_user uuid)
RETURNS TABLE (project_id uuid, release_id uuid, seq int, title text, since timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT ON (p.id) p.id, r.id, r.seq, r.title, r.awaiting_since
    FROM user_projects(p_user) up
    JOIN projects p ON p.id = up.id AND p.engine = 'waiting'
    JOIN releases r ON r.project_id = p.id AND r.status = 'planned' AND r.kind <> 'hotfix'
                   AND r.start_confirmed_at IS NULL AND r.awaiting_since IS NOT NULL
   WHERE NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.project_id = p.id AND c.status = 'open')
     AND EXISTS (SELECT 1 FROM milestones m JOIN tasks t ON t.milestone_id = m.id WHERE m.release_id = r.id)
   ORDER BY p.id, r.seq
$$;
REVOKE ALL ON FUNCTION user_awaiting_releases FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_awaiting_releases TO autopilot_app;
