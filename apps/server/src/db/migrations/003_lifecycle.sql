-- Auto Pilot phase 2: the project lifecycle (conception and planning).
-- The engine (src/lifecycle/engine.ts) is the only writer of stages; people act
-- on it through checkpoints. Everything here is org-scoped and under RLS.

CREATE TYPE project_phase AS ENUM ('conception', 'planning', 'construction', 'stable');
CREATE TYPE engine_state AS ENUM ('idle', 'running', 'waiting', 'blocked', 'done');
CREATE TYPE stage_status AS ENUM ('pending', 'running', 'waiting', 'done', 'skipped', 'failed');

ALTER TABLE projects
  ADD COLUMN phase project_phase NOT NULL DEFAULT 'conception',
  ADD COLUMN quality_preset text NOT NULL DEFAULT 'standard' CHECK (quality_preset IN ('prototype', 'standard', 'premium')),
  ADD COLUMN presence text NOT NULL DEFAULT 'supervised' CHECK (presence IN ('supervised', 'unattended')),
  ADD COLUMN language text NOT NULL DEFAULT 'pt-BR' CHECK (language ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  ADD COLUMN idea text,
  ADD COLUMN engine engine_state NOT NULL DEFAULT 'idle',
  ADD COLUMN engine_note text,
  ADD COLUMN lifecycle_started_at timestamptz;

-- Which lifecycle stage a step works for (NULL for steps a person started by hand).
ALTER TABLE steps
  ADD COLUMN stage text,
  ADD COLUMN stage_meta jsonb NOT NULL DEFAULT '{}';
CREATE INDEX steps_project_stage ON steps(project_id, stage) WHERE stage IS NOT NULL;

CREATE TABLE project_stages (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  stage text NOT NULL,
  seq int NOT NULL,
  status stage_status NOT NULL DEFAULT 'pending',
  round int NOT NULL DEFAULT 0,
  data jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, stage),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

-- Every version of every document the lifecycle produces (brief, PRD, architecture, UX, UI, plan).
CREATE TABLE artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('brief', 'prd', 'architecture', 'ux', 'ui', 'plan')),
  version int NOT NULL,
  title text,
  content text NOT NULL,
  summary text,
  data jsonb NOT NULL DEFAULT '{}',
  step_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, kind, version),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  target text NOT NULL CHECK (target IN ('prd', 'design', 'plan')),
  round int NOT NULL,
  artifact_versions jsonb NOT NULL,
  findings jsonb NOT NULL,
  scores jsonb NOT NULL,
  overall int NOT NULL,
  cutoff int NOT NULL,
  passed boolean NOT NULL,
  reasons jsonb NOT NULL DEFAULT '[]',
  summary text,
  step_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, target, round),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

-- Points where the engine waits for a person (Confirm PRD, Confirm plan, review rounds exhausted).
CREATE TABLE checkpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  stage text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('confirm', 'rounds_exhausted')),
  summary text NOT NULL,
  options jsonb NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'decided')),
  decision text,
  note text,
  decided_by uuid REFERENCES users(id),
  decided_by_policy boolean NOT NULL DEFAULT false,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX checkpoints_one_open ON checkpoints(project_id) WHERE status = 'open';

-- The plan: releases -> milestones -> tasks. Rewritten as a whole on each plan version.
CREATE TABLE releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  seq int NOT NULL,
  title text NOT NULL,
  goal text NOT NULL DEFAULT '',
  plan_version int NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (project_id, seq),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  release_id uuid NOT NULL,
  seq int NOT NULL,
  title text NOT NULL,
  goal text NOT NULL DEFAULT '',
  exit_check text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'closed')),
  UNIQUE (org_id, id),
  UNIQUE (release_id, seq),
  FOREIGN KEY (org_id, release_id) REFERENCES releases(org_id, id) ON DELETE CASCADE
);

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  milestone_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^T-[0-9]{3,5}$'),
  seq int NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  acceptance jsonb NOT NULL DEFAULT '[]',
  class text NOT NULL DEFAULT 'standard' CHECK (class IN ('expedite', 'current', 'standard', 'intangible', 'change')),
  estimate text CHECK (estimate IN ('S', 'M', 'L')),
  depends_on jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'review', 'done', 'blocked')),
  UNIQUE (project_id, key),
  FOREIGN KEY (org_id, milestone_id) REFERENCES milestones(org_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_stages','artifacts','reviews','checkpoints','releases','milestones','tasks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY org_isolation ON %I USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO autopilot_app', t);
  END LOOP;
END $$;
