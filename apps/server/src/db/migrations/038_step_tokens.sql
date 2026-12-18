-- Tokens per stage. A step paid by a gateway or an API key reports tokens and no
-- cost (only the Claude subscription's steps count in money and in the budget).
ALTER TABLE step_costs ADD COLUMN tokens bigint NOT NULL DEFAULT 0;

CREATE FUNCTION usage_tokens(u jsonb) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(u->'tokens') = 'number' THEN (u->>'tokens')::numeric::bigint ELSE 0 END
$$;

CREATE OR REPLACE FUNCTION step_costs_track() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE step_costs SET steps = steps - 1, cost_usd = cost_usd - usage_cost(OLD.usage), duration_ms = duration_ms - usage_duration(OLD.usage),
           tokens = tokens - usage_tokens(OLD.usage)
     WHERE project_id = OLD.project_id AND stage = coalesce(OLD.stage, 'avulso');
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO step_costs AS k (project_id, stage, steps, cost_usd, duration_ms, tokens)
    VALUES (NEW.project_id, coalesce(NEW.stage, 'avulso'), 1, usage_cost(NEW.usage), usage_duration(NEW.usage), usage_tokens(NEW.usage))
    ON CONFLICT (project_id, stage) DO UPDATE
      SET steps = k.steps + 1, cost_usd = k.cost_usd + excluded.cost_usd, duration_ms = k.duration_ms + excluded.duration_ms,
          tokens = k.tokens + excluded.tokens;
  END IF;
  RETURN NULL;
END $$;
