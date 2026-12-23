-- Where a finished step's time went (src/step-timing.ts): tests, other tools, the AI, waiting; and its tools and their errors.
ALTER TABLE steps ADD COLUMN timing jsonb;
