-- The diagrams of the system being built (architecture, data model, deployment):
-- the model that came with the architecture or the study of the code, and the
-- draw.io file the server drew from it; the latest of each kind.
CREATE TABLE diagrams (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('architecture', 'data', 'deploy')),
  version int NOT NULL DEFAULT 1,
  title text NOT NULL,
  subtitle text NOT NULL DEFAULT '',
  basis text NOT NULL DEFAULT 'planned' CHECK (basis IN ('planned', 'built')),
  model jsonb NOT NULL,
  drawio text NOT NULL,
  step_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, kind)
);
ALTER TABLE diagrams ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON diagrams USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON diagrams TO autopilot_app;

