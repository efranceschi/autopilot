-- What each task changed, for review in the page: the files and the unified diff
-- against where the task started (cut by the agent at 400k characters).
ALTER TABLE tasks
  ADD COLUMN files jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN diff text;
