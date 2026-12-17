-- The dashboard, the notification bell and the "N running" counter read every project
-- a person sees. Row-level security shows one project per transaction, so they used to run
-- several queries per project on every change; these functions read them all in one call,
-- only for the projects user_projects() gives that person.

-- Steps that finished well in the last days (dashboard counts).
CREATE INDEX IF NOT EXISTS steps_project_succeeded ON steps(project_id, finished_at DESC) WHERE state = 'succeeded';

-- Steps running and waiting in the queue, over all the person's projects.
CREATE FUNCTION user_step_totals(p_user uuid)
RETURNS TABLE (running int, queued int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(*) FILTER (WHERE s.state IN ('dispatched', 'waiting'))::int,
         count(*) FILTER (WHERE s.state = 'queued')::int
    FROM user_projects(p_user) up
    JOIN steps s ON s.project_id = up.id AND s.state IN ('queued', 'dispatched', 'waiting')
$$;

-- One row per project with what the dashboard shows about it.
CREATE FUNCTION user_dashboard(p_user uuid)
RETURNS TABLE (id uuid, phase text, engine text, note text, settings jsonb, checkpoint jsonb, asks jsonb,
               queued int, running int, failed7d int, succeeded7d int, cost7d float8, last_activity timestamptz,
               active jsonb, failed jsonb, open_issues int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.phase::text, p.engine::text, p.engine_note, p.settings,
         (SELECT jsonb_build_object('id', c.id, 'kind', c.kind, 'stage', c.stage, 'summary', c.summary, 'createdAt', c.created_at)
            FROM checkpoints c WHERE c.project_id = p.id AND c.status = 'open' LIMIT 1),
         coalesce((SELECT jsonb_agg(jsonb_build_object('stepId', a.step_id, 'kind', a.kind, 'createdAt', a.created_at, 'type', s.type) ORDER BY a.created_at)
            FROM step_asks a JOIN steps s ON s.id = a.step_id
           WHERE a.project_id = p.id AND a.answered_at IS NULL AND s.state IN ('queued', 'dispatched', 'waiting')), '[]'),
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state = 'queued')::int,
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state IN ('dispatched', 'waiting'))::int,
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state = 'failed' AND s.finished_at > now() - interval '7 days')::int,
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state = 'succeeded' AND s.finished_at > now() - interval '7 days')::int,
         (SELECT round(coalesce(sum((s.usage->>'costUsd')::numeric), 0), 4)::float8 FROM steps s
           WHERE s.project_id = p.id AND s.created_at > now() - interval '7 days'),
         (SELECT max(s.created_at) FROM steps s WHERE s.project_id = p.id),
         coalesce((SELECT jsonb_agg(x ORDER BY x."createdAt" DESC) FROM (
            SELECT s.id AS "stepId", s.type, s.state, s.stage, s.created_at AS "createdAt", s.machine_id AS "machineId",
                   s.input->'task'->>'key' AS "taskKey", s.input->'task'->>'title' AS "taskTitle"
              FROM steps s WHERE s.project_id = p.id AND s.state IN ('queued', 'dispatched', 'waiting')
             ORDER BY s.created_at DESC LIMIT 20) x), '[]'),
         coalesce((SELECT jsonb_agg(x ORDER BY x."finishedAt" DESC) FROM (
            SELECT s.id AS "stepId", s.type, s.stage, left(split_part(s.error, E'\n', 1), 300) AS error, s.finished_at AS "finishedAt"
              FROM steps s WHERE s.project_id = p.id AND s.state = 'failed' AND s.finished_at > now() - interval '7 days'
             ORDER BY s.finished_at DESC LIMIT 5) x), '[]'),
         (SELECT count(*) FROM issues i WHERE i.project_id = p.id AND i.status = 'open')::int
    FROM user_projects(p_user) up JOIN projects p ON p.id = up.id
$$;

-- One row per project with what the notification bell derives from it.
CREATE FUNCTION user_notification_sources(p_user uuid, p_days int, p_actions text[])
RETURNS TABLE (id uuid, engine text, note text, settings jsonb, checkpoint jsonb, asks jsonb, failed jsonb, events jsonb, queued int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.engine::text, p.engine_note, p.settings,
         (SELECT jsonb_build_object('id', c.id, 'kind', c.kind, 'stage', c.stage, 'created_at', c.created_at)
            FROM checkpoints c WHERE c.project_id = p.id AND c.status = 'open' LIMIT 1),
         coalesce((SELECT jsonb_agg(jsonb_build_object('step_id', a.step_id, 'kind', a.kind, 'created_at', a.created_at, 'type', s.type) ORDER BY a.created_at)
            FROM step_asks a JOIN steps s ON s.id = a.step_id
           WHERE a.project_id = p.id AND a.answered_at IS NULL AND s.state IN ('queued', 'dispatched', 'waiting')), '[]'),
         coalesce((SELECT jsonb_agg(x ORDER BY x.finished_at DESC) FROM (
            SELECT s.id, s.type, s.stage, s.error, s.finished_at FROM steps s
             WHERE s.project_id = p.id AND s.state = 'failed' AND s.finished_at > now() - make_interval(days => p_days)
             ORDER BY s.finished_at DESC LIMIT 20) x), '[]'),
         coalesce((SELECT jsonb_agg(x ORDER BY x.at DESC) FROM (
            SELECT l.id, l.action, l.target, l.detail, l.at FROM audit_log l
             WHERE l.project_id = p.id AND l.action = ANY(p_actions) AND l.at > now() - make_interval(days => p_days)
               AND l.actor_user_id IS DISTINCT FROM p_user
             ORDER BY l.at DESC LIMIT 30) x), '[]'),
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state = 'queued')::int
    FROM user_projects(p_user) up JOIN projects p ON p.id = up.id
$$;

REVOKE ALL ON FUNCTION user_step_totals, user_dashboard, user_notification_sources FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_step_totals, user_dashboard, user_notification_sources TO autopilot_app;
