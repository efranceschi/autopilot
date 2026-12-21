-- The strategy (models, effort, corrections and cut-offs) belongs to each project now
-- (Configurações › Estratégia): a project without its own runs the ready-made one of its
-- quality preset, so existing projects need nothing. The server keeps only the minimums.
UPDATE server_settings SET value = value - 'models' - 'escalation' - 'levels' - 'cutoffs' WHERE key = 'tuning';
