-- Task and issue keys grow past T-99999 and I-99999 (1,000 milestones of 100 tasks).
ALTER TABLE tasks DROP CONSTRAINT tasks_key_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_key_check CHECK (key ~ '^T-[0-9]{3,7}$');
ALTER TABLE issues DROP CONSTRAINT issues_key_check;
ALTER TABLE issues ADD CONSTRAINT issues_key_check CHECK (key ~ '^I-[0-9]{3,7}$');

-- Old executions keep a short log: their last lines and the lines that show an error.
-- How many lines were dropped is kept on the step, so the page can say so.
ALTER TABLE steps ADD COLUMN events_dropped int NOT NULL DEFAULT 0, ADD COLUMN compacted_at timestamptz;
CREATE INDEX IF NOT EXISTS steps_to_compact ON steps(finished_at) WHERE finished_at IS NOT NULL AND compacted_at IS NULL;

-- Compacts up to p_limit steps that finished more than p_days ago; returns how many lines it dropped.
CREATE FUNCTION compact_step_logs(p_days int, p_keep int, p_limit int)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s record;
  n bigint;
  total bigint := 0;
BEGIN
  FOR s IN
    SELECT st.id FROM steps st
     WHERE st.finished_at IS NOT NULL AND st.finished_at < now() - make_interval(days => p_days) AND st.compacted_at IS NULL
     ORDER BY st.finished_at LIMIT p_limit
  LOOP
    DELETE FROM step_events e
     WHERE e.step_id = s.id
       AND e.seq < (SELECT min(seq) FROM (SELECT seq FROM step_events WHERE step_id = s.id ORDER BY seq DESC LIMIT p_keep) last)
       AND e.kind <> 'stderr'
       AND NOT (e.kind IN ('tool_result', 'log') AND e.text ~* '^(falhou|fail|error|erro)|denied|recusad');
    GET DIAGNOSTICS n = ROW_COUNT;
    -- A step with nothing to drop is marked too, so it is not looked at again.
    UPDATE steps SET events_dropped = n, compacted_at = now() WHERE id = s.id;
    total := total + n;
  END LOOP;
  RETURN total;
END $$;
REVOKE ALL ON FUNCTION compact_step_logs FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compact_step_logs TO autopilot_app;
