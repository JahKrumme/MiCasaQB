-- Multi-company QuickBooks — Stage 1. Replaces the single-row-per-realm
-- qbo_connections table with one keyed by an explicit connection_id (minted
-- by MiCasaCRM and shared verbatim over the signed service assertion — see
-- MiCasaCRM-workers migration 0043_accounting_entities.sql), so more than
-- one QuickBooks company can be connected at once without one silently
-- orphaning another (the old TokenRepository.getActiveRealmId() picked
-- "whichever row was updated most recently," which meant a second realm_id
-- connecting left the first one encrypted-but-permanently-unreachable).
--
-- AES-GCM AAD stays bound to realm_id (unchanged — see src/lib/crypto.ts),
-- so this migration copies ciphertext/IV verbatim: zero re-encryption risk
-- to a live production token. connection_id is purely a new lookup key
-- layered on top; decrypt logic in tokenRepository.ts is untouched.
--
-- Also extends oauth_state with the connection-scoped fields the CRM-
-- initiated OAuth callback needs to carry across the round trip (Part 9:
-- connection attempt id, the CRM accounting-entity key, an optional return
-- URL) — still opaque/server-side-only, nothing new is exposed to the
-- client via the state value itself.

ALTER TABLE qbo_connections RENAME TO qbo_connections_legacy;

CREATE TABLE qbo_connections (
  connection_id             TEXT PRIMARY KEY,
  external_connection_key   TEXT,
  realm_id                  TEXT NOT NULL,
  encrypted_token_bundle    TEXT,
  encryption_iv              TEXT,
  key_version                INTEGER NOT NULL DEFAULT 1,
  access_token_expires_at    INTEGER,
  refresh_token_expires_at   INTEGER,
  token_version               INTEGER NOT NULL DEFAULT 1,
  status                      TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected')),
  connected_at                INTEGER NOT NULL,
  disconnected_at             INTEGER,
  last_refresh_at              INTEGER,
  last_failure_at              INTEGER,
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL
);

-- Defense in depth (Part 10 — duplicate QuickBooks company protection): the
-- DB itself refuses two simultaneously-`connected` rows for the same
-- realm_id, even if application code has a bug. A `disconnected` row never
-- collides with anything, so reconnecting after a clean disconnect is
-- unaffected.
CREATE UNIQUE INDEX qbo_connections_active_realm ON qbo_connections(realm_id) WHERE status = 'connected';
CREATE INDEX qbo_connections_realm ON qbo_connections(realm_id);

-- encrypted_token_bundle/encryption_iv/access_token_expires_at are nullable
-- above only to support a disconnected row whose tokens have been cleared
-- (see TokenRepository.markDisconnected) — every row backfilled below is
-- `connected` and keeps its real (non-null) ciphertext untouched.
INSERT INTO qbo_connections
  (connection_id, external_connection_key, realm_id, encrypted_token_bundle, encryption_iv, key_version,
   access_token_expires_at, refresh_token_expires_at, token_version, status, connected_at, created_at, updated_at)
SELECT
  lower(hex(randomblob(16))), NULL, realm_id, encrypted_token_bundle, encryption_iv, key_version,
  access_token_expires_at, refresh_token_expires_at, token_version, 'connected', created_at, created_at, updated_at
FROM qbo_connections_legacy;

DROP TABLE qbo_connections_legacy;

ALTER TABLE oauth_state ADD COLUMN connection_id TEXT;
ALTER TABLE oauth_state ADD COLUMN external_connection_key TEXT;
ALTER TABLE oauth_state ADD COLUMN return_url TEXT;
