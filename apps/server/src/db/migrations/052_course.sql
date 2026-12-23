-- Automatic course correction (src/course.ts): the step of the model/effort ladder each milestone started at and
-- reached, and the log of every change.
ALTER TABLE milestones
  ADD COLUMN course_start int,
  ADD COLUMN course_level int,
  -- The one last attempt, a step above, after the gate ran out of rounds.
  ADD COLUMN course_extra boolean NOT NULL DEFAULT false;

CREATE TABLE course_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- Null: a change of the project's own level by a person (lock, unlock).
  milestone_id uuid,
  from_level int NOT NULL,
  to_level int NOT NULL,
  reason text NOT NULL CHECK (reason IN ('gate_failed', 'last_attempt', 'learned_up', 'learned_down', 'test_failed', 'locked', 'unlocked')),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id, milestone_id) REFERENCES milestones(project_id, id) ON DELETE CASCADE
);
CREATE INDEX course_changes_project ON course_changes(project_id, at);
ALTER TABLE course_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON course_changes USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT, INSERT, UPDATE, DELETE ON course_changes TO autopilot_app;
