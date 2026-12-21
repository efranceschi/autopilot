-- How many steps one agent runs at once, chosen by an administrator on the Agentes page.
-- Empty: what the agent's own config says (maxParallelSteps, 2 unless changed), so existing agents need nothing.
ALTER TABLE machines ADD COLUMN max_parallel int CHECK (max_parallel BETWEEN 1 AND 16);
