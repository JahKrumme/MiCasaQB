-- Encrypted storage for the Gmail sender OAuth connection ("Connect Gmail
-- Sender" flow), replacing the old manual GMAIL_REFRESH_TOKEN-via-Playground
-- process. Mirrors qbo_connections (0001_init.sql) but keyed by sender email
-- instead of realm_id, and with no access-token expiry tracking — Gmail
-- access tokens are never cached (see src/lib/gmail.ts's getAccessToken()),
-- so only the refresh token bundle needs persisting here.
CREATE TABLE IF NOT EXISTS gmail_connections (
  sender_email TEXT PRIMARY KEY,
  encrypted_token_bundle TEXT NOT NULL,
  encryption_iv TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
