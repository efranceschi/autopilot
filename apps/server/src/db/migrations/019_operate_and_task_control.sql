-- "Só manutenção": take over existing code for issues and hotfixes only, without
-- PRD, design or plan. Tasks can be skipped and prioritized by a person.
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_start_mode_check;
ALTER TABLE projects ADD CONSTRAINT projects_start_mode_check CHECK (start_mode IN ('idea', 'existing', 'operate'));
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check CHECK (status IN ('todo', 'doing', 'review', 'done', 'blocked', 'skipped'));
-- Higher runs first among the tasks that are ready (ties: plan order).
ALTER TABLE tasks ADD COLUMN priority int NOT NULL DEFAULT 0;
