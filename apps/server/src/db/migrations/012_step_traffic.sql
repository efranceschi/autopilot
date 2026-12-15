-- Bytes and time of a step's calls to its machine, in total and per operation,
-- with what the relay spared the tunnel (files read again unchanged, output not
-- sent twice). Written when the step ends.
ALTER TABLE steps ADD COLUMN traffic jsonb;
