-- First-time tips each person has already seen (welcome, pre-flight checklist, the phases explained,
-- the first model escalation...): { "<tip>": "<when it was seen>" }. Empty means everything shows again.
ALTER TABLE users ADD COLUMN tips jsonb NOT NULL DEFAULT '{}'::jsonb;
