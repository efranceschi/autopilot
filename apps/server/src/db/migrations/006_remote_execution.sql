-- Protocol 2: steps run on the server and only their operations run on the
-- machines. A step that was running when the server stopped cannot resume, so
-- at startup it is marked failed (the project waits for "Continuar").
CREATE FUNCTION fail_interrupted_steps(p_reason text) RETURNS TABLE (org_id uuid, step_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS
$$ UPDATE steps SET state = 'failed', error = p_reason, finished_at = now()
    WHERE state IN ('dispatched', 'waiting')
   RETURNING org_id, id $$;

REVOKE ALL ON FUNCTION fail_interrupted_steps FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fail_interrupted_steps TO autopilot_app;
