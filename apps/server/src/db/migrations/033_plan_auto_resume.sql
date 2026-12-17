-- Whether a step that hits the Claude plan's limit waits for the reset and goes on by itself (default) or fails.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS plan_auto_resume boolean NOT NULL DEFAULT true;
