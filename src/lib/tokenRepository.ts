import type { Env } from '../env';
import { decryptJson, encryptJson, importEncryptionKey } from './crypto';

export interface TokenBundle {
  access_token: string;
  refresh_token: string;
  token_type: string;
  access_token_expires_at: number; // epoch ms
  refresh_token_expires_at: number | null; // epoch ms
  realm_id: string;
}

export interface StoredConnection {
  connectionId: string;
  realmId: string;
  externalConnectionKey: string | null;
  bundle: TokenBundle;
  tokenVersion: number;
  keyVersion: number;
}

export interface ConnectionSummary {
  connectionId: string;
  realmId: string;
  externalConnectionKey: string | null;
  status: 'connected' | 'disconnected';
  connectedAt: number;
  disconnectedAt: number | null;
  lastRefreshAt: number | null;
  lastFailureAt: number | null;
}

const CURRENT_KEY_VERSION = 1;

/**
 * Maps a key_version column value to the Worker secret holding that key.
 * To rotate: add a new secret (e.g. TOKEN_ENCRYPTION_KEY_V2), bump
 * CURRENT_KEY_VERSION, and add a case here. Existing rows keep decrypting
 * with whichever key produced them until they are next re-saved (which always
 * re-encrypts under CURRENT_KEY_VERSION).
 */
function resolveKeyForVersion(env: Env, keyVersion: number): string {
  switch (keyVersion) {
    case 1:
      return env.TOKEN_ENCRYPTION_KEY;
    default:
      throw new Error(`Unknown encryption key_version: ${keyVersion}`);
  }
}

interface ConnectionRow {
  connection_id: string;
  external_connection_key: string | null;
  realm_id: string;
  encrypted_token_bundle: string | null;
  encryption_iv: string | null;
  key_version: number;
  token_version: number;
  status: 'connected' | 'disconnected';
  connected_at: number;
  disconnected_at: number | null;
  last_refresh_at: number | null;
  last_failure_at: number | null;
}

function toSummary(row: ConnectionRow): ConnectionSummary {
  return {
    connectionId: row.connection_id,
    realmId: row.realm_id,
    externalConnectionKey: row.external_connection_key,
    status: row.status,
    connectedAt: row.connected_at,
    disconnectedAt: row.disconnected_at,
    lastRefreshAt: row.last_refresh_at,
    lastFailureAt: row.last_failure_at
  };
}

export class TokenRepository {
  constructor(private readonly env: Env) {}

  private get db(): D1Database {
    return this.env.DB;
  }

  private async decryptRow(row: ConnectionRow): Promise<StoredConnection | null> {
    if (!row.encrypted_token_bundle || !row.encryption_iv || row.status !== 'connected') return null;
    const key = await importEncryptionKey(resolveKeyForVersion(this.env, row.key_version));
    // AAD stays bound to realm_id (not connection_id) — unchanged from the
    // single-connection schema, see this migration's header comment.
    const bundle = await decryptJson<TokenBundle>(key, { ciphertext: row.encrypted_token_bundle, iv: row.encryption_iv }, row.realm_id);
    return {
      connectionId: row.connection_id,
      realmId: row.realm_id,
      externalConnectionKey: row.external_connection_key,
      bundle,
      tokenVersion: row.token_version,
      keyVersion: row.key_version
    };
  }

  async getConnectionById(connectionId: string): Promise<StoredConnection | null> {
    const row = await this.db.prepare(`SELECT * FROM qbo_connections WHERE connection_id = ?`).bind(connectionId).first<ConnectionRow>();
    return row ? this.decryptRow(row) : null;
  }

  /** Kept for the legacy realm_id-keyed API (qboClient.ts's exported functions, still called by the unchanged staff-facing routes in qbo.ts). */
  async getConnection(realmId: string): Promise<StoredConnection | null> {
    const row = await this.db.prepare(`SELECT * FROM qbo_connections WHERE realm_id = ? AND status = 'connected'`).bind(realmId).first<ConnectionRow>();
    return row ? this.decryptRow(row) : null;
  }

  /** Any row (connected or disconnected) for this realm — used for duplicate-connection detection and staff-flow reconnect-to-same-row lookup. Never decrypts. */
  async findAnyByRealmId(realmId: string): Promise<ConnectionSummary | null> {
    const row = await this.db.prepare(`SELECT * FROM qbo_connections WHERE realm_id = ? ORDER BY updated_at DESC LIMIT 1`).bind(realmId).first<ConnectionRow>();
    return row ? toSummary(row) : null;
  }

  /** The currently-connected row for this realm, if any — used specifically for Part 10's duplicate-realm check (a different connection_id already holds this realm). Never decrypts. */
  async getActiveByRealmId(realmId: string): Promise<ConnectionSummary | null> {
    const row = await this.db.prepare(`SELECT * FROM qbo_connections WHERE realm_id = ? AND status = 'connected'`).bind(realmId).first<ConnectionRow>();
    return row ? toSummary(row) : null;
  }

  async listConnections(): Promise<ConnectionSummary[]> {
    const { results } = await this.db.prepare(`SELECT * FROM qbo_connections ORDER BY updated_at DESC`).all<ConnectionRow>();
    return (results ?? []).map(toSummary);
  }

  async listActiveConnections(): Promise<ConnectionSummary[]> {
    const { results } = await this.db.prepare(`SELECT * FROM qbo_connections WHERE status = 'connected' ORDER BY updated_at DESC`).all<ConnectionRow>();
    return (results ?? []).map(toSummary);
  }

  /**
   * Returns the realm_id of the single active connection, if any — kept
   * only for the unchanged legacy staff-facing surface (src/routes/qbo.ts,
   * qboApi.ts, chat.ts — session-cookie-authenticated, predates the CRM
   * integration, has no connection_id concept of its own; see
   * docs/QUICKBOOKS_MULTI_COMPANY.md). Never used by src/routes/internal.ts
   * (the CRM-facing surface), which always resolves an explicit
   * connection_id via requireConnectedRealm() in that file.
   */
  async getActiveRealmId(): Promise<string | null> {
    const row = await this.db.prepare(`SELECT realm_id FROM qbo_connections WHERE status = 'connected' ORDER BY updated_at DESC LIMIT 1`).first<{ realm_id: string }>();
    return row?.realm_id ?? null;
  }

  /**
   * First-time save (or reconnect) on OAuth callback. A repeat
   * connectionId updates the same row in place — this is how a reconnect
   * preserves the CRM's entity mapping (Part 20) without the caller having
   * to do anything special. externalConnectionKey is reference/audit-only
   * (the CRM's accounting_entity_id) and is only ever set on first insert.
   */
  async upsertConnection(connectionId: string, realmId: string, externalConnectionKey: string | null, bundle: TokenBundle): Promise<void> {
    const key = await importEncryptionKey(resolveKeyForVersion(this.env, CURRENT_KEY_VERSION));
    const { ciphertext, iv } = await encryptJson(key, bundle, realmId);
    const now = Date.now();

    await this.db
      .prepare(
        `INSERT INTO qbo_connections
           (connection_id, external_connection_key, realm_id, encrypted_token_bundle, encryption_iv, key_version,
            access_token_expires_at, refresh_token_expires_at, token_version, status, connected_at, disconnected_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'connected', ?, NULL, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           realm_id = excluded.realm_id,
           encrypted_token_bundle = excluded.encrypted_token_bundle,
           encryption_iv = excluded.encryption_iv,
           key_version = excluded.key_version,
           access_token_expires_at = excluded.access_token_expires_at,
           refresh_token_expires_at = excluded.refresh_token_expires_at,
           token_version = qbo_connections.token_version + 1,
           status = 'connected',
           connected_at = excluded.connected_at,
           disconnected_at = NULL,
           updated_at = excluded.updated_at`
      )
      .bind(
        connectionId,
        externalConnectionKey,
        realmId,
        ciphertext,
        iv,
        CURRENT_KEY_VERSION,
        bundle.access_token_expires_at,
        bundle.refresh_token_expires_at,
        now,
        now,
        now
      )
      .run();
  }

  /**
   * Saves a refreshed token bundle only if the stored token_version still
   * matches `expectedVersion` (optimistic concurrency). Returns saved: false
   * — without throwing — if another request already refreshed first; the
   * caller is expected to reload and use that newer bundle instead of ever
   * overwriting it with a stale one.
   */
  async saveRefreshedTokens(connectionId: string, expectedVersion: number, bundle: TokenBundle): Promise<{ saved: boolean }> {
    const key = await importEncryptionKey(resolveKeyForVersion(this.env, CURRENT_KEY_VERSION));
    const { ciphertext, iv } = await encryptJson(key, bundle, bundle.realm_id);
    const now = Date.now();

    const result = await this.db
      .prepare(
        `UPDATE qbo_connections SET
           encrypted_token_bundle = ?,
           encryption_iv = ?,
           key_version = ?,
           access_token_expires_at = ?,
           refresh_token_expires_at = ?,
           token_version = token_version + 1,
           last_refresh_at = ?,
           updated_at = ?
         WHERE connection_id = ? AND token_version = ? AND status = 'connected'`
      )
      .bind(ciphertext, iv, CURRENT_KEY_VERSION, bundle.access_token_expires_at, bundle.refresh_token_expires_at, now, now, connectionId, expectedVersion)
      .run();

    return { saved: (result.meta.changes ?? 0) > 0 };
  }

  async recordFailure(connectionId: string): Promise<void> {
    await this.db.prepare(`UPDATE qbo_connections SET last_failure_at = ?, updated_at = ? WHERE connection_id = ?`).bind(Date.now(), Date.now(), connectionId).run();
  }

  /**
   * Soft-disconnect (Part 21): marks the row disconnected and clears the
   * encrypted token columns (tokens are actually gone, not just hidden) —
   * but the row itself survives so the audit trail and connection identity
   * stay intact for a possible future reconnect. Replaces the previous
   * hard DELETE.
   */
  async markDisconnected(connectionId: string): Promise<void> {
    const now = Date.now();
    await this.db
      .prepare(
        `UPDATE qbo_connections SET
           status = 'disconnected',
           disconnected_at = ?,
           encrypted_token_bundle = NULL,
           encryption_iv = NULL,
           updated_at = ?
         WHERE connection_id = ?`
      )
      .bind(now, now, connectionId)
      .run();
  }
}
