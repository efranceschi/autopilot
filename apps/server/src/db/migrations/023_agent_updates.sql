-- Updates of agents asked from the server: pending until the agent comes back
-- on the version the server hands out, or until it fails (update_error).
ALTER TABLE machines
  ADD COLUMN update_requested_at timestamptz,
  ADD COLUMN update_requested_by uuid REFERENCES users(id),
  ADD COLUMN update_error text;
