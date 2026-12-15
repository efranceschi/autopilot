-- Runtime role: data access only, always subject to RLS on project-scoped tables.
GRANT USAGE ON SCHEMA public TO autopilot_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO autopilot_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO autopilot_app;
GRANT EXECUTE ON FUNCTION app_project, user_projects, pair_machine, machine_queued_steps, machine_step_project, accept_invite TO autopilot_app;
REVOKE ALL ON schema_migrations FROM autopilot_app;
