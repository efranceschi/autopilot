-- A picture or a file a person sends with an answer (ask-files.ts). It is uploaded while they write, and has a path
-- once the answer was sent: where it was put in the project's folder for the AI to open.
CREATE TABLE ask_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  step_id uuid NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  ask_id text NOT NULL,
  name text NOT NULL,
  mime text NOT NULL,
  data bytea NOT NULL,
  path text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ask_files_ask ON ask_files(step_id, ask_id);
CREATE INDEX ask_files_project ON ask_files(project_id);
ALTER TABLE ask_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON ask_files USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON ask_files TO autopilot_app;
