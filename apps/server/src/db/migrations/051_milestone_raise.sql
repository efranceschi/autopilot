-- After a gate runs out of rounds, a person may have this milestone's corrections run with a stronger model or
-- more effort. Empty: the project's strategy.
ALTER TABLE milestones ADD COLUMN raised_model text, ADD COLUMN raised_effort text;
