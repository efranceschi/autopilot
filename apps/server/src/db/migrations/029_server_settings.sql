-- Server-wide settings that administrators change on the Administração page (one JSON value per key).
CREATE TABLE server_settings (
  key text PRIMARY KEY CHECK (key ~ '^[a-z_]{1,40}$'),
  value jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON server_settings TO autopilot_app;
