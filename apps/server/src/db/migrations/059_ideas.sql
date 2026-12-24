-- An idea someone tries as a clickable prototype before asking for it, and the pictures that come with requests and ideas.
CREATE TABLE ideas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text text NOT NULL,
  -- The type the person picked; null when the interview is to propose one.
  kind text CHECK (kind IN ('bug', 'improvement', 'change')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filed', 'discarded')),
  -- The request it became.
  issue_id uuid REFERENCES issues(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ideas_project ON ideas(project_id, status, created_at);
CREATE INDEX ideas_issue ON ideas(issue_id) WHERE issue_id IS NOT NULL;
CREATE TABLE idea_versions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  idea_id uuid NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  version int NOT NULL,
  title text NOT NULL,
  -- The prototype in words, for who builds it; its screens are in data {styles, screens}.
  content text NOT NULL,
  summary text NOT NULL DEFAULT '',
  -- What the person asked for in this version, and the answer.
  request text NOT NULL DEFAULT '',
  changes text NOT NULL DEFAULT '',
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (idea_id, version)
);
-- A picture is uploaded first and belongs to nothing until its request or idea is created.
CREATE TABLE request_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_id uuid REFERENCES issues(id) ON DELETE CASCADE,
  idea_id uuid REFERENCES ideas(id) ON DELETE CASCADE,
  mime text NOT NULL,
  data bytea NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX request_images_issue ON request_images(issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX request_images_idea ON request_images(idea_id) WHERE idea_id IS NOT NULL;
CREATE INDEX request_images_loose ON request_images(project_id, created_at) WHERE issue_id IS NULL AND idea_id IS NULL;
ALTER TABLE ideas ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON ideas USING (project_id = app_project()) WITH CHECK (project_id = app_project());
ALTER TABLE idea_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON idea_versions USING (project_id = app_project()) WITH CHECK (project_id = app_project());
ALTER TABLE request_images ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON request_images USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON ideas, idea_versions, request_images TO autopilot_app;
