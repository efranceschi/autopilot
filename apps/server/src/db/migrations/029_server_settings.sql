-- Settings of the whole server, changed by administrators (the routes check it; no project owns them).
CREATE TABLE server_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON server_settings TO autopilot_app;
