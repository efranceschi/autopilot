-- Kinds drawn only when a person asks for them: internal components, outside integrations,
-- roles and permissions, events, the sequence of a critical operation and the flow of data.
ALTER TABLE diagrams DROP CONSTRAINT IF EXISTS diagrams_kind_check;
ALTER TABLE diagrams ADD CONSTRAINT diagrams_kind_check CHECK (kind IN (
  'architecture', 'data', 'deploy', 'flow', 'states',
  'components', 'integrations', 'permissions', 'events', 'sequence', 'dataflow'));
