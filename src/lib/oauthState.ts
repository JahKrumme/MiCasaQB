import type { Env } from '../env';
import { randomToken } from './crypto';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes to complete the OAuth round trip

export interface OAuthStateExtra {
  // The CRM-minted connection_id this attempt belongs to (multi-company
  // QuickBooks — Part 9). Undefined for the unchanged staff-facing flow.
  connectionId?: string;
  // The CRM's accounting_entity_id, reference-only. Never trusted as an
  // authorization decision on its own — connectionId is.
  externalConnectionKey?: string;
  // Where to redirect after the callback completes, in place of the
  // default CRM_BASE_URL + /finance.html. Server-side-configured value
  // only ever set by createOAuthState's own caller (never taken from the
  // callback request itself), so this can never become an open redirect.
  returnUrl?: string;
}

export async function createOAuthState(env: Env, userId: string, extra: OAuthStateExtra = {}): Promise<string> {
  const state = randomToken(24);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO oauth_state (state, user_id, created_at, expires_at, used, connection_id, external_connection_key, return_url) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`
  )
    .bind(state, userId, now, now + STATE_TTL_MS, extra.connectionId ?? null, extra.externalConnectionKey ?? null, extra.returnUrl ?? null)
    .run();
  return state;
}

export type OAuthStateResult =
  | { ok: true; connectionId: string | null; externalConnectionKey: string | null; returnUrl: string | null }
  | { ok: false; reason: 'missing' | 'mismatch' | 'expired' | 'reused' | 'wrong_user' };

/**
 * Validates and atomically consumes an OAuth state value. Rejects missing,
 * mismatched (cookie vs. callback param), expired, reused, or user-mismatched
 * state. The UPDATE ... WHERE used = 0 makes consumption atomic — a replayed
 * callback can never mark the same state used twice. On success, returns the
 * connection-scoped fields the state row carried (all null for the
 * unchanged staff-facing flow, which never sets them).
 */
export async function validateAndConsumeOAuthState(
  env: Env,
  cookieState: string | undefined,
  callbackState: string | undefined,
  currentUserId: string
): Promise<OAuthStateResult> {
  if (!cookieState || !callbackState) return { ok: false, reason: 'missing' };
  if (cookieState !== callbackState) return { ok: false, reason: 'mismatch' };

  const row = await env.DB.prepare(`SELECT user_id, expires_at, used, connection_id, external_connection_key, return_url FROM oauth_state WHERE state = ?`)
    .bind(callbackState)
    .first<{ user_id: string; expires_at: number; used: number; connection_id: string | null; external_connection_key: string | null; return_url: string | null }>();

  if (!row) return { ok: false, reason: 'missing' };
  if (row.used === 1) return { ok: false, reason: 'reused' };
  if (row.expires_at < Date.now()) return { ok: false, reason: 'expired' };
  if (row.user_id !== currentUserId) return { ok: false, reason: 'wrong_user' };

  const consumed = await env.DB.prepare(`UPDATE oauth_state SET used = 1 WHERE state = ? AND used = 0`).bind(callbackState).run();
  if ((consumed.meta.changes ?? 0) === 0) return { ok: false, reason: 'reused' };

  return { ok: true, connectionId: row.connection_id, externalConnectionKey: row.external_connection_key, returnUrl: row.return_url };
}
