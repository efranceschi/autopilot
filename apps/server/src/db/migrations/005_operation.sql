-- Auto Pilot phase 4: operation (issues, hotfixes, maintenance, scope changes, deploys).

CREATE TABLE issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^I-[0-9]{3,5}$'),
  seq int NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('bug', 'improvement', 'change')),
  severity text CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  -- Class of service, as in dev-kit: expedite (hotfix), current (the milestone being built),
  -- standard (next maintenance), intangible (polish), change (reopens conception).
  class text NOT NULL CHECK (class IN ('expedite', 'current', 'standard', 'intangible', 'change')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'scheduled', 'done', 'rejected')),
  task_id uuid,
  release_id uuid,
  reported_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (project_id, key),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

ALTER TABLE releases
  ADD COLUMN kind text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'hotfix', 'maintenance')),
  ADD COLUMN deploy jsonb;

ALTER TABLE releases DROP CONSTRAINT releases_status_check;
ALTER TABLE releases ADD CONSTRAINT releases_status_check
  CHECK (status IN ('planned', 'building', 'reviewing', 'awaiting_approval', 'finalizing', 'deploying', 'released'));

ALTER TABLE tasks ADD COLUMN issue_id uuid;

ALTER TABLE issues ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON issues USING (org_id = app_org()) WITH CHECK (org_id = app_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON issues TO autopilot_app;
