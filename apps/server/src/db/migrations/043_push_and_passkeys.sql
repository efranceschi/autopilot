-- Notices on the phone (Web Push): each browser or installed app that turned them on.
-- The endpoint is the push service's address for that browser; p256dh and auth encrypt the message.
CREATE TABLE push_subscriptions (
  endpoint text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  -- The interface language on that device when it subscribed ("en" or "pt-BR"): the notice's text.
  lang text NOT NULL DEFAULT 'en',
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO autopilot_app;

-- Which notifications (by the bell's key) a person was already sent to their devices, so each goes once.
CREATE TABLE push_sent (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX push_sent_at ON push_sent(sent_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_sent TO autopilot_app;

-- Sign-in with a fingerprint, face or device PIN (passkeys, WebAuthn). id is the credential id (base64url).
CREATE TABLE passkeys (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_user ON passkeys(user_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON passkeys TO autopilot_app;
