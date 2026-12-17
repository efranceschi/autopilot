-- Cost and time per stage, kept up to date as steps report their usage: the project page
-- and the spending limit used to add up the usage JSON of every step on every load.
CREATE TABLE step_costs (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  stage text NOT NULL,
  steps int NOT NULL DEFAULT 0,
  cost_usd numeric NOT NULL DEFAULT 0,
  duration_ms bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, stage)
);
ALTER TABLE step_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON step_costs USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT ON step_costs TO autopilot_app;

-- A step's usage as numbers (a missing or malformed value counts as zero).
CREATE FUNCTION usage_cost(u jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(u->'costUsd') = 'number' THEN (u->>'costUsd')::numeric ELSE 0 END
$$;
CREATE FUNCTION usage_duration(u jsonb) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(u->'durationMs') = 'number' THEN (u->>'durationMs')::numeric::bigint ELSE 0 END
$$;

-- Runs as the owner: steps change in a project's transaction and in functions that cross projects.
CREATE FUNCTION step_costs_track() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE step_costs SET steps = steps - 1, cost_usd = cost_usd - usage_cost(OLD.usage), duration_ms = duration_ms - usage_duration(OLD.usage)
     WHERE project_id = OLD.project_id AND stage = coalesce(OLD.stage, 'avulso');
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO step_costs AS k (project_id, stage, steps, cost_usd, duration_ms)
    VALUES (NEW.project_id, coalesce(NEW.stage, 'avulso'), 1, usage_cost(NEW.usage), usage_duration(NEW.usage))
    ON CONFLICT (project_id, stage) DO UPDATE
      SET steps = k.steps + 1, cost_usd = k.cost_usd + excluded.cost_usd, duration_ms = k.duration_ms + excluded.duration_ms;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER step_costs_insert AFTER INSERT OR DELETE ON steps FOR EACH ROW EXECUTE FUNCTION step_costs_track();
CREATE TRIGGER step_costs_update AFTER UPDATE OF usage, stage, project_id ON steps FOR EACH ROW
  WHEN (OLD.usage IS DISTINCT FROM NEW.usage OR OLD.stage IS DISTINCT FROM NEW.stage OR OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION step_costs_track();

INSERT INTO step_costs (project_id, stage, steps, cost_usd, duration_ms)
SELECT project_id, coalesce(stage, 'avulso'), count(*), sum(usage_cost(usage)), sum(usage_duration(usage))
  FROM steps GROUP BY 1, 2;

-- The projects list also says what runs now and when the project last moved, to filter and sort by activity.
DROP FUNCTION user_project_heads(uuid);
CREATE FUNCTION user_project_heads(p_user uuid)
RETURNS TABLE (id uuid, phase text, engine text, engine_note text, decision text, running int, queued int, last_activity timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.phase::text, p.engine::text, p.engine_note,
         (SELECT c.kind FROM checkpoints c WHERE c.project_id = p.id AND c.status = 'open' LIMIT 1),
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state IN ('dispatched', 'waiting'))::int,
         (SELECT count(*) FROM steps s WHERE s.project_id = p.id AND s.state = 'queued')::int,
         greatest(p.created_at, (SELECT s.created_at FROM steps s WHERE s.project_id = p.id ORDER BY s.created_at DESC LIMIT 1))
    FROM user_projects(p_user) up JOIN projects p ON p.id = up.id
$$;
REVOKE ALL ON FUNCTION user_project_heads FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_project_heads TO autopilot_app;
