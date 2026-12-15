-- GitHub (through the machine's gh CLI): the pull request of each release,
-- and the GitHub issue an Auto Pilot issue was imported from.
ALTER TABLE releases ADD COLUMN pr jsonb;
ALTER TABLE issues ADD COLUMN external jsonb;
CREATE UNIQUE INDEX issues_external_github ON issues (project_id, ((external->>'number')::int)) WHERE external->>'source' = 'github';
