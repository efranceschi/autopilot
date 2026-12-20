-- Quality: a phase of its own between construction and stable. The release is
-- checked as a whole (a release gate) before its review and approval.
ALTER TYPE project_phase ADD VALUE IF NOT EXISTS 'quality' AFTER 'construction';
-- The release gate lives in a milestone of its own, so a failure gets fix tasks and another round like any gate.
ALTER TABLE milestones DROP CONSTRAINT milestones_kind_check;
ALTER TABLE milestones ADD CONSTRAINT milestones_kind_check CHECK (kind IN ('normal', 'fixes', 'loose', 'quality'));
