-- What a project decided and learned, in documents by subject (src/conventions.ts). A document nobody changed yet has no row: it is the standard one.
CREATE TABLE conventions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  subject text NOT NULL,
  version int NOT NULL,
  content text NOT NULL,
  -- The person who saved it; null when a step noted something.
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, subject, version)
);
-- Rules a step proposed: one holds only after a person accepts it.
CREATE TABLE convention_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  text text NOT NULL,
  origin text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX convention_rules_project ON convention_rules(project_id, status);
ALTER TABLE conventions ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON conventions USING (project_id = app_project()) WITH CHECK (project_id = app_project());
ALTER TABLE convention_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON convention_rules USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON conventions, convention_rules TO autopilot_app;
