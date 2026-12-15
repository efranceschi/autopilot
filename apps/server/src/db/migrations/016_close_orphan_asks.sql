-- Asks left open by steps that already ended (a restart, a retry) can no
-- longer be answered: close them so the pages stop showing them.
UPDATE step_asks a SET answer = '{"expired":true}', answered_at = now()
  FROM steps s
 WHERE s.id = a.step_id AND a.answered_at IS NULL AND s.state IN ('succeeded', 'failed', 'cancelled', 'timed_out');
