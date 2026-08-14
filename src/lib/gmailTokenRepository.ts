import type { Env } from '../env';
import { decryptJson, encryptJson, importEncryptionKey } from './crypto';

export interface GmailTokenBundle {
  refresh_token: string;
  token_type: string;
  scope: string;
}

export interface StoredGmailConnection {
  senderEmail: string;
  bundle: GmailTokenBundle;
  tokenVersion: number;
  keyVersion: number;
}

const CURRENT_KEY_VERSION = 1;

/**
 * Same key resolution as tokenRepository.ts's resolveKeyForVersion — shares
 * TOKEN_ENCRYPTION_KEY with the QBO connection table (different D1 table,
 * same encryption key; AAD is the sender email instead of a realm ID, so
 * ciphertext from one table can never be decrypted as if it were the other).
 */
function resolveKeyForVersion(env: Env, keyVersion: number): string {
  switch (keyVersion) {
    case 1:
      return env.TOKEN_ENCRYPTION_KEY;
    default:
      throw new Error(`Unknown encryption key_version: ${keyVersion}`);
  }
}

export class GmailTokenRepository {
  constructor(private readonly env: Env) {}

  private get db(): D1Database {
    return this.env.DB;
  }

  async getConnection(senderEmail: string): Promise<StoredGmailConnection | null> {
    const row = await this.db
      .prepare(
        `SELECT sender_email, encrypted_token_bundle, encryption_iv, key_version, token_version
         FROM gmail_connections WHERE sender_email = ?`
      )
      .bind(senderEmail)
      .first<{
        sender_email: string;
        encrypted_token_bundle: string;
        encryption_iv: string;
        key_version: number;
        token_version: number;
      }>();

    if (!row) return null;

    const key = await importEncryptionKey(resolveKeyForVersion(this.env, row.key_version));
    const bundle = await decryptJson<GmailTokenBundle>(
      key,
      { ciphertext: row.encrypted_token_bundle, iv: row.encryption_iv },
      row.sender_email
    );

    return {
      senderEmail: row.sender_email,
      bundle,
      tokenVersion: row.token_version,
      keyVersion: row.key_version
    };
  }

  /** Returns the email of the single active connected sender, if any. */
  async getActiveSenderEmail(): Promise<string | null> {
    const row = await this.db
      .prepare(`SELECT sender_email FROM gmail_connections ORDER BY updated_at DESC LIMIT 1`)
      .first<{ sender_email: string }>();
    return row?.sender_email ?? null;
  }

  /** First-time save on OAuth callback, or overwrite on reconnect (e.g. a different sender mailbox). */
  async upsertConnection(senderEmail: string, bundle: GmailTokenBundle): Promise<void> {
    const key = await importEncryptionKey(resolveKeyForVersion(this.env, CURRENT_KEY_VERSION));
    const { ciphertext, iv } = await encryptJson(key, bundle, senderEmail);
    const now = Date.now();

    await this.db
      .prepare(
        `INSERT INTO gmail_connections
           (sender_email, encrypted_token_bundle, encryption_iv, key_version, token_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(sender_email) DO UPDATE SET
           encrypted_token_bundle = excluded.encrypted_token_bundle,
           encryption_iv = excluded.encryption_iv,
           key_version = excluded.key_version,
           token_version = gmail_connections.token_version + 1,
           updated_at = excluded.updated_at`
      )
      .bind(senderEmail, ciphertext, iv, CURRENT_KEY_VERSION, now, now)
      .run();
  }

  async deleteConnection(senderEmail: string): Promise<void> {
    await this.db.prepare(`DELETE FROM gmail_connections WHERE sender_email = ?`).bind(senderEmail).run();
  }
}
