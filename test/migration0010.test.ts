// migrations/0010_multi_connection.sql — verifies the backfill of a
// pre-existing single-connection production row: it must survive with its
// ciphertext untouched (no re-encryption) and remain decryptable under the
// unchanged AAD convention (realm_id), while gaining a fresh connection_id.
// Applied against a hand-built DB stopped at migration 0009 — deliberately
// NOT using test/helpers/testEnv.ts, which always applies every migration
// (including 0010) up front and so has no "pre-migration" moment to seed.
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { encryptJson, decryptJson, importEncryptionKey } from '../src/lib/crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, '../migrations');

function readMigration(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name), 'utf-8');
}

const PRE_MULTI_CONNECTION_MIGRATIONS = [
  '0001_init.sql',
  '0002_users_updated_at.sql',
  '0003_roles_invitations_audit.sql',
  '0004_user_theme_preference.sql',
  '0005_internal_assertion_jti.sql',
  '0006_internal_action_tokens.sql',
  '0007_billing_profiles.sql',
  '0008_billing_effective_date.sql',
  '0009_gmail_connections.sql'
];

async function randomBase64Key(): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

describe('migration 0010 — existing single-connection row backfill', () => {
  it('assigns a connection_id without touching ciphertext, and the row remains decryptable', async () => {
    const db = new DatabaseSync(':memory:');
    for (const name of PRE_MULTI_CONNECTION_MIGRATIONS) db.exec(readMigration(name));

    const base64Key = await randomBase64Key();
    const key = await importEncryptionKey(base64Key);
    const realmId = 'legacy-realm-1234';
    const bundle = {
      access_token: 'legacy-access-token',
      refresh_token: 'legacy-refresh-token',
      token_type: 'bearer',
      access_token_expires_at: Date.now() + 3600_000,
      refresh_token_expires_at: Date.now() + 1_000_000_000,
      realm_id: realmId
    };
    const { ciphertext, iv } = await encryptJson(key, bundle, realmId);
    const now = Date.now();
    db.prepare(
      `INSERT INTO qbo_connections (realm_id, encrypted_token_bundle, encryption_iv, key_version, access_token_expires_at, refresh_token_expires_at, token_version, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, 1, ?, ?)`
    ).run(realmId, ciphertext, iv, bundle.access_token_expires_at, bundle.refresh_token_expires_at, now, now);

    db.exec(readMigration('0010_multi_connection.sql'));

    const row = db.prepare(`SELECT * FROM qbo_connections WHERE realm_id = ?`).get(realmId) as Record<string, unknown>;
    expect(row).toBeTruthy();
    expect(typeof row.connection_id).toBe('string');
    expect((row.connection_id as string).length).toBeGreaterThan(0);
    expect(row.external_connection_key).toBeNull(); // unmapped — Stage 2's Admin migration UI assigns this explicitly, never guessed
    expect(row.status).toBe('connected');
    expect(row.encrypted_token_bundle).toBe(ciphertext); // copied verbatim — zero re-encryption
    expect(row.encryption_iv).toBe(iv);

    const decrypted = await decryptJson<typeof bundle>(key, { ciphertext: row.encrypted_token_bundle as string, iv: row.encryption_iv as string }, realmId);
    expect(decrypted.access_token).toBe('legacy-access-token');

    db.close();
  });

  it('a fresh install with no pre-existing connection migrates cleanly to an empty qbo_connections table', async () => {
    const db = new DatabaseSync(':memory:');
    for (const name of PRE_MULTI_CONNECTION_MIGRATIONS) db.exec(readMigration(name));
    db.exec(readMigration('0010_multi_connection.sql'));

    const rows = db.prepare(`SELECT * FROM qbo_connections`).all();
    expect(rows.length).toBe(0);

    // oauth_state gained the three new nullable columns without erroring.
    db.exec(`INSERT INTO oauth_state (state, user_id, created_at, expires_at, used) VALUES ('s1', 'u1', 0, 0, 0)`);
    const stateRow = db.prepare(`SELECT connection_id, external_connection_key, return_url FROM oauth_state WHERE state = 's1'`).get() as Record<string, unknown>;
    expect(stateRow.connection_id).toBeNull();
    expect(stateRow.external_connection_key).toBeNull();
    expect(stateRow.return_url).toBeNull();

    db.close();
  });
});
