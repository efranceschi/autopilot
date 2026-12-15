-- A step stopped by its time limit (or by a question nobody answered in time)
-- ends as timed_out, apart from one a person cancelled.
ALTER TYPE step_state ADD VALUE IF NOT EXISTS 'timed_out' AFTER 'cancelled';
