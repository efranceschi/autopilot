-- Runtime role: data access only, always subject to RLS on org-scoped tables.
GRANT USAGE ON SCHEMA public TO autopilot_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO autopilot_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO autopilot_app;
GRANT EXECUTE ON FUNCTION app_org, user_orgs, create_org, pair_machine, machine_identity, accept_invite TO autopilot_app;
REVOKE ALL ON schema_migrations FROM autopilot_app;
