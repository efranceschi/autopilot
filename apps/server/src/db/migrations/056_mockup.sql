-- The mockup a new project may show before its requirements are written: its screens live in data {styles, screens}.
ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_check CHECK (kind IN ('brief', 'mockup', 'prd', 'architecture', 'ux', 'ui', 'plan'));
