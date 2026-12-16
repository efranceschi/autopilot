-- Plain-words summaries of dense screens (a failure, a review out of rounds, a
-- conflict), written by a small model and kept while their material is the same.
CREATE TABLE summaries (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key text NOT NULL,
  input_hash text NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, key)
);
ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON summaries USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON summaries TO autopilot_app;
