-- Tokens and money for every provider (the top bar's usage button). A step's usage now says
-- its provider, its payer and its tokens and price per model; a gateway's price is an estimate
-- at list price times its owner's adjustment, and counts in the project's budget too.

-- A gateway's price against the list price, in % (-30: 30% less).
ALTER TABLE model_provider ADD COLUMN price_adjust_pct int NOT NULL DEFAULT 0
  CHECK (price_adjust_pct BETWEEN -100 AND 1000);

-- Each person's own monthly reference for what they spend (a soft limit: it shows, it never stops a step).
ALTER TABLE users ADD COLUMN usage_limit_usd numeric CHECK (usage_limit_usd IS NULL OR usage_limit_usd > 0);

CREATE INDEX steps_finished ON steps(finished_at) WHERE usage IS NOT NULL;

-- What the steps finished since p_since spent, one row per step and model, over every project:
-- p_user's (they paid) or, with p_user NULL, everyone's. Steps from before this migration have one
-- row with their total tokens and money and no provider.
CREATE FUNCTION usage_rows(p_user uuid, p_since timestamptz)
RETURNS TABLE (at timestamptz, project_id uuid, project_name text, payer uuid, provider text, model text, tokens bigint, cache_read bigint, cost numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.finished_at, s.project_id, p.name, coalesce((s.usage->>'payer')::uuid, s.created_by, p.created_by), s.usage->>'provider',
         coalesce(m.key, s.usage->'models'->>0),
         CASE WHEN m.key IS NULL THEN usage_tokens(s.usage)
              ELSE coalesce((m.value->>'input')::numeric, 0) + coalesce((m.value->>'output')::numeric, 0)
                 + coalesce((m.value->>'cacheRead')::numeric, 0) + coalesce((m.value->>'cacheWrite')::numeric, 0) END::bigint,
         coalesce((m.value->>'cacheRead')::numeric, 0)::bigint,
         CASE WHEN m.key IS NULL THEN usage_cost(s.usage) ELSE coalesce((m.value->>'costUsd')::numeric, 0) END
    FROM steps s
    JOIN projects p ON p.id = s.project_id
    LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(s.usage->'byModel') = 'object' THEN s.usage->'byModel' ELSE '{}'::jsonb END) m ON true
   WHERE s.usage IS NOT NULL AND s.finished_at >= p_since
     AND (p_user IS NULL OR coalesce((s.usage->>'payer')::uuid, s.created_by, p.created_by) = p_user)
$$;

REVOKE ALL ON FUNCTION usage_rows FROM PUBLIC;
GRANT EXECUTE ON FUNCTION usage_rows TO autopilot_app;
