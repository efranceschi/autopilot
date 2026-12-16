-- Autonomy level per project (1 to 4), replacing the two-way "presence".
-- presence stays, kept in step (3 and up = unattended), for older readers.
ALTER TABLE projects
  ADD COLUMN autonomy smallint NOT NULL DEFAULT 1 CHECK (autonomy BETWEEN 1 AND 4);
UPDATE projects SET autonomy = 3 WHERE presence = 'unattended';
