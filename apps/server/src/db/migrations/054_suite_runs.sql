-- Results of the whole test suite by the exact content of the files (src/suite-runs.ts): the same content is not tested twice.
CREATE TABLE suite_runs (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  machine_id uuid NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  -- The git tree of the files as they were, uncommitted changes included.
  tree text NOT NULL,
  command text NOT NULL,
  run jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX suite_runs_key ON suite_runs(project_id, machine_id, tree, md5(command));
ALTER TABLE suite_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON suite_runs USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON suite_runs TO autopilot_app;
