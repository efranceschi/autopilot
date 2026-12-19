-- What changed, at a glance: a step's file changes ("change" lines of its log)
-- are summed on every load, and a task's diff gets its files and lines counted
-- once, when it is written, so the board shows "3 +20 −5" without reading it.
CREATE INDEX step_events_change ON step_events(step_id) WHERE kind = 'change';

ALTER TABLE tasks ADD COLUMN diff_stat jsonb;

CREATE FUNCTION task_diff_stat(d text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN d IS NULL THEN NULL ELSE (
    SELECT jsonb_build_object(
      'add', count(*) FILTER (WHERE l LIKE '+%' AND l NOT LIKE '+++ %'),
      'del', count(*) FILTER (WHERE l LIKE '-%' AND l NOT LIKE '--- %'))
      FROM regexp_split_to_table(d, E'\n') l) END
$$;

CREATE FUNCTION tasks_diff_stat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.diff_stat := task_diff_stat(NEW.diff);
  RETURN NEW;
END $$;

CREATE TRIGGER tasks_diff_stat BEFORE INSERT OR UPDATE OF diff ON tasks
  FOR EACH ROW EXECUTE FUNCTION tasks_diff_stat();

UPDATE tasks SET diff_stat = task_diff_stat(diff) WHERE diff IS NOT NULL;
