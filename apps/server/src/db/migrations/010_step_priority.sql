-- A person can move a waiting step ahead: higher priority runs first, then the
-- oldest. Prioritizing stores the time, so the latest choice wins.
ALTER TABLE steps ADD COLUMN priority int NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION machine_queued_steps(p_machine uuid) RETURNS TABLE (id uuid, project_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT id, project_id FROM steps WHERE machine_id = p_machine AND state = 'queued' ORDER BY priority DESC, created_at $$;
