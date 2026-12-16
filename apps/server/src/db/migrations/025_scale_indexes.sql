-- Large projects (hundreds of releases, thousands of tasks, issues and steps):
-- indexes for the queries the pages run, and the projects list's state in one call.

-- Backlog: a milestone's tasks in board order; counts by state.
CREATE INDEX IF NOT EXISTS tasks_milestone ON tasks(milestone_id, priority DESC, seq);
CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_id, status);
-- Issues by state, newest first.
CREATE INDEX IF NOT EXISTS issues_project_status ON issues(project_id, status, seq DESC);
-- Quality: reviews and gates of a project in time order.
CREATE INDEX IF NOT EXISTS reviews_project_at ON reviews(project_id, created_at);
CREATE INDEX IF NOT EXISTS gates_project_at ON gates(project_id, created_at);
-- Decision history, newest first.
CREATE INDEX IF NOT EXISTS checkpoints_project_at ON checkpoints(project_id, created_at DESC);
-- Steps in flight and recent failures (dashboard, notifications, queue).
CREATE INDEX IF NOT EXISTS steps_project_active ON steps(project_id, created_at DESC) WHERE state IN ('queued', 'dispatched', 'waiting');
CREATE INDEX IF NOT EXISTS steps_project_failed ON steps(project_id, finished_at DESC) WHERE state = 'failed';
-- The executions of a task or of a release.
CREATE INDEX IF NOT EXISTS steps_project_task ON steps(project_id, (stage_meta->>'key'), created_at DESC);
CREATE INDEX IF NOT EXISTS steps_project_release ON steps(project_id, (stage_meta->>'releaseId'), created_at DESC);
-- Questions waiting for an answer.
CREATE INDEX IF NOT EXISTS step_asks_open ON step_asks(project_id, created_at) WHERE answered_at IS NULL;

-- Phase, engine state and the open decision of every project the user sees, for the
-- projects list (rows of many projects: RLS shows one project per transaction).
CREATE FUNCTION user_project_heads(p_user uuid)
RETURNS TABLE (id uuid, phase text, engine text, engine_note text, decision text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.phase::text, p.engine::text, p.engine_note,
         (SELECT c.kind FROM checkpoints c WHERE c.project_id = p.id AND c.status = 'open' LIMIT 1)
    FROM user_projects(p_user) up JOIN projects p ON p.id = up.id
$$;
REVOKE ALL ON FUNCTION user_project_heads FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_project_heads TO autopilot_app;
