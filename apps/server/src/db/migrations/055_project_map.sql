-- How the project installs, builds, checks and tests, as Claude read it in the project (src/project-map-store.ts): {map, key, notes}.
ALTER TABLE projects ADD COLUMN project_map jsonb;
