-- The folder of a project on an agent (machine): relative to the first folder
-- allowed on the agent, or absolute inside one of them. NULL: <allowed>/<project key>.
-- The agent checks it; the server only stores it.
ALTER TABLE machine_projects ADD COLUMN path text;
