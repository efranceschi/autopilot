-- Two more kinds of diagram: the user's main flow (from the UX) and the states of the entities that have a lifecycle.
ALTER TABLE diagrams DROP CONSTRAINT IF EXISTS diagrams_kind_check;
ALTER TABLE diagrams ADD CONSTRAINT diagrams_kind_check CHECK (kind IN ('architecture', 'data', 'deploy', 'flow', 'states'));
