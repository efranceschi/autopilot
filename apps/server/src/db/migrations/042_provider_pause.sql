-- The provider refused a request for a reason a retry does not fix (a gateway's budget ran out, a 403):
-- the person's steps pause until they continue, sign in again or save the provider anew.
ALTER TABLE model_provider
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN paused_note text;
