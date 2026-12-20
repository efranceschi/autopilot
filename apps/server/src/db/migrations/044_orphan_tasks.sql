-- Guardrail: a task "in progress" must have a step working on it. When the step for it
-- ended and the task did not move (a result the engine failed to store, a lost
-- notice), the watchdog finds it here, across projects, to settle it.
CREATE FUNCTION orphan_doing_tasks(p_grace interval) RETURNS TABLE (project_id uuid, task_id uuid, step_id uuid, step_state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT t.project_id, t.id, s.id, s.state::text
     FROM tasks t
     LEFT JOIN LATERAL (
       SELECT st.id, st.state, st.finished_at FROM steps st
        WHERE st.project_id = t.project_id AND st.stage = 'implement' AND st.stage_meta->>'taskId' = t.id::text
        ORDER BY st.created_at DESC LIMIT 1
     ) s ON true
    WHERE t.status = 'doing'
      AND (s.id IS NULL OR s.state IN ('succeeded', 'failed', 'cancelled', 'timed_out'))
      AND coalesce(s.finished_at, t.started_at, now()) < now() - p_grace $$;

REVOKE ALL ON FUNCTION orphan_doing_tasks FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orphan_doing_tasks TO autopilot_app;
