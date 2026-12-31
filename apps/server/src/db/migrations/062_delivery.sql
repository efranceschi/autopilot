-- What a release delivers, told to who approves it: {headline, story, shots, chosen, checked, unchecked} (protocol: Delivery).
ALTER TABLE releases ADD COLUMN delivery jsonb;
-- A screen of the product, as the AI photographed it: before and after, for a release; the screens it looked at, for a gate.
CREATE TABLE captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  step_id uuid NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  release_id uuid REFERENCES releases(id) ON DELETE CASCADE,
  milestone_id uuid REFERENCES milestones(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT '',
  mime text NOT NULL,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX captures_project ON captures(project_id);
CREATE INDEX captures_step ON captures(step_id);
CREATE INDEX captures_release ON captures(release_id) WHERE release_id IS NOT NULL;
CREATE INDEX captures_milestone ON captures(milestone_id) WHERE milestone_id IS NOT NULL;
ALTER TABLE captures ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON captures USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON captures TO autopilot_app;
