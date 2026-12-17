-- Planning by hand (the Backlog board): a task may wait outside any release
-- ("Sem release"), a release may hold loose items Claude has not grouped into
-- milestones yet ("A organizar"), and what a person placed is kept on a replan.
ALTER TABLE tasks ALTER COLUMN milestone_id DROP NOT NULL;
ALTER TABLE tasks ADD COLUMN pinned boolean NOT NULL DEFAULT false;
ALTER TABLE releases ADD COLUMN pinned boolean NOT NULL DEFAULT false;

ALTER TABLE milestones DROP CONSTRAINT milestones_kind_check;
ALTER TABLE milestones ADD CONSTRAINT milestones_kind_check CHECK (kind IN ('normal', 'fixes', 'loose'));

-- The tasks outside any release, in the order they came in.
CREATE INDEX IF NOT EXISTS tasks_pool ON tasks(project_id, seq) WHERE milestone_id IS NULL;
