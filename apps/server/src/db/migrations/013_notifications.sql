-- The notification bell. Notifications themselves are not stored: the server
-- derives them from what is already in the database (decisions and questions
-- waiting, failed steps, project events in the audit log, a new server
-- version). Only which of them each person has already read is kept here.
CREATE TABLE notification_reads (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX notification_reads_at ON notification_reads(read_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_reads TO autopilot_app;
