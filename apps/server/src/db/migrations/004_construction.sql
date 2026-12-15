-- Auto Pilot phase 3: construction (milestones, QA gates) and releases.

ALTER TABLE projects
  -- parallel: tasks built at once; test/build: commands the gate runs (empty = the gate finds them).
  ADD COLUMN settings jsonb NOT NULL DEFAULT '{"parallel": 2}';

ALTER TABLE releases
  ADD COLUMN status text NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned', 'building', 'reviewing', 'awaiting_approval', 'finalizing', 'released')),
  ADD COLUMN version text,
  ADD COLUMN review_markdown text,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN released_at timestamptz,
  ADD COLUMN tag text,
  ADD COLUMN main_commit text;

ALTER TABLE milestones DROP CONSTRAINT milestones_status_check;
ALTER TABLE milestones
  ADD CONSTRAINT milestones_status_check CHECK (status IN ('planned', 'active', 'qa', 'closed')),
  -- normal milestones come from the plan; fixes milestones from a rejected release (M<k>.<i>).
  ADD COLUMN kind text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'fixes')),
  ADD COLUMN label text,
  ADD COLUMN fix_round int NOT NULL DEFAULT 0,
  ADD COLUMN extra_rounds int NOT NULL DEFAULT 0,
  ADD COLUMN base_commit text,
  ADD COLUMN forced boolean NOT NULL DEFAULT false,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN closed_at timestamptz;

ALTER TABLE tasks
  ADD COLUMN kind text NOT NULL DEFAULT 'feature' CHECK (kind IN ('feature', 'fix')),
  ADD COLUMN origin jsonb,
  ADD COLUMN blocked_reason text,
  ADD COLUMN commit text,
  ADD COLUMN summary text,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN done_at timestamptz;

CREATE TABLE gates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  milestone_id uuid NOT NULL,
  round int NOT NULL,
  hard_floor jsonb NOT NULL,
  exit_check jsonb NOT NULL,
  findings jsonb NOT NULL,
  scores jsonb NOT NULL,
  overall int NOT NULL,
  cutoff int NOT NULL,
  passed boolean NOT NULL,
  reasons jsonb NOT NULL DEFAULT '[]',
  summary text,
  step_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (milestone_id, round),
  FOREIGN KEY (project_id, milestone_id) REFERENCES milestones(project_id, id) ON DELETE CASCADE
);

ALTER TABLE checkpoints DROP CONSTRAINT checkpoints_kind_check;
ALTER TABLE checkpoints ADD CONSTRAINT checkpoints_kind_check CHECK (kind IN ('confirm', 'rounds_exhausted', 'release'));

ALTER TABLE gates ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON gates USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON gates TO autopilot_app;
