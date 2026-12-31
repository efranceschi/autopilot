-- How often the project gets it right (routes/project-accuracy.ts).
-- An answer (a person's or the recommendation's) corrected later, by question: the next tasks follow the correction.
ALTER TABLE step_asks ADD COLUMN corrected jsonb, ADD COLUMN corrected_by uuid REFERENCES users(id) ON DELETE SET NULL, ADD COLUMN corrected_at timestamptz;
-- The release a bug came from: suggested when the bug is opened, true only once a person confirmed it.
ALTER TABLE issues ADD COLUMN origin_release_id uuid REFERENCES releases(id) ON DELETE SET NULL, ADD COLUMN origin_confirmed boolean NOT NULL DEFAULT false;
