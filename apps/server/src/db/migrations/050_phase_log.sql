-- When a project entered each phase: the phase line shows when each phase ended and how
-- long it took. A trigger writes it, so every path that changes the phase is covered.
CREATE TABLE project_phase_log (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phase project_phase NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_phase_log_project ON project_phase_log (project_id, at);

ALTER TABLE project_phase_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_isolation ON project_phase_log USING (project_id = app_project()) WITH CHECK (project_id = app_project());
GRANT SELECT ON project_phase_log TO autopilot_app;

-- Runs as the table's owner: the change may come from a session without the project set.
CREATE FUNCTION log_project_phase() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.phase IS DISTINCT FROM OLD.phase THEN
    INSERT INTO project_phase_log (project_id, phase) VALUES (NEW.id, NEW.phase);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_phase_log AFTER INSERT OR UPDATE OF phase ON projects
  FOR EACH ROW EXECUTE FUNCTION log_project_phase();
