-- Each person's model provider: the Claude subscription of before, or a
-- Claude API key, or a gateway that speaks the Anthropic Messages format
-- (Databricks AI Gateway, LiteLLM, another one). One active provider per
-- person; changing the kind replaces it. Every saved subscription token stays
-- as a provider of kind 'subscription'.
ALTER TABLE anthropic_credential RENAME TO model_provider;
ALTER TABLE model_provider RENAME COLUMN oauth_token_enc TO secret_enc;
ALTER TABLE model_provider RENAME COLUMN oauth_token_hint TO secret_hint;
ALTER TABLE model_provider
  ADD COLUMN kind text NOT NULL DEFAULT 'subscription'
    CHECK (kind IN ('subscription', 'anthropic_api', 'databricks', 'litellm', 'custom')),
  -- The gateway's Anthropic-format address; NULL for the subscription and an Anthropic API key.
  ADD COLUMN base_url text,
  -- The real model name at this provider for each level the administrator picks per kind of work.
  ADD COLUMN model_strong text NOT NULL DEFAULT 'claude-opus-5-5',
  ADD COLUMN model_medium text NOT NULL DEFAULT 'claude-sonnet-5-5',
  ADD COLUMN model_fast text NOT NULL DEFAULT 'claude-haiku-5-5',
  -- The gateway refuses Claude Code's pre-release request fields: runs turn them off (found by Testar).
  ADD COLUMN compat boolean NOT NULL DEFAULT false,
  -- The last Testar.
  ADD COLUMN checked_at timestamptz,
  ADD COLUMN check_ok boolean,
  ADD COLUMN check_note text,
  ADD CONSTRAINT model_provider_gateway_url CHECK (kind IN ('subscription', 'anthropic_api') OR base_url IS NOT NULL);
ALTER TABLE model_provider ALTER COLUMN kind DROP DEFAULT;
ALTER TABLE model_provider RENAME CONSTRAINT anthropic_credential_pkey TO model_provider_pkey;

-- `claude_ready`: this person has a model provider (the function names the table).
CREATE OR REPLACE FUNCTION user_projects(p_user uuid)
RETURNS TABLE (id uuid, key text, name text, description text, created_at timestamptz, my_roles text[],
               owner boolean, claude_ready boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.key, p.name, p.description, p.created_at,
         coalesce(array_agg(pm.role::text ORDER BY pm.role) FILTER (WHERE pm.user_id IS NOT NULL), '{}'::text[]),
         p.created_by = p_user,
         EXISTS (SELECT 1 FROM model_provider mp WHERE mp.user_id = p_user)
    FROM projects p
    LEFT JOIN project_memberships pm ON pm.project_id = p.id AND pm.user_id = p_user
   WHERE p.archived_at IS NULL
   GROUP BY p.id
  HAVING count(pm.user_id) > 0
      OR p.created_by = p_user
      OR (SELECT is_admin FROM users WHERE users.id = p_user)
   ORDER BY p.name
$$;
