-- Run once as a Postgres superuser. Two roles:
--   autopilot_owner  owns the schema and runs migrations (bypasses RLS as table owner)
--   autopilot_app    used by the running server; every project-scoped table is filtered by RLS
-- Change the passwords before using outside a local machine.
CREATE ROLE autopilot_owner LOGIN PASSWORD 'owner';
CREATE ROLE autopilot_app LOGIN PASSWORD 'app';
CREATE DATABASE autopilot OWNER autopilot_owner;
