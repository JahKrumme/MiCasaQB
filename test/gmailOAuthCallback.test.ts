// The Gmail "Connect Gmail Sender" OAuth callback (src/routes/gmailOAuthCallback.ts)
// is, like the QBO CRM-initiated callback, reachable by a third party
// (Google) with no application session of any kind — these tests focus on
// the adversarial cases as much as the happy path, and explicitly assert
// that no secret ever appears in a log line or a browser-visible response.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { createOAuthState } from '../src/lib/oauthState';
import { GmailTokenRepository } from '../src/lib/gmailTokenRepository';

const BASE = 'https://test.example.com';

function req(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, init);
}

function testEnvWithCrm() {
  return createTestEnv({ CRM_BASE_URL: 'https://crm.test.example.com' });
}

async function mintServiceAssertion(env: ReturnType<typeof createTestEnv>, permissions: string[]) {
  return signTestAssertion(env.FINANCE_INTERNAL_SECRET!, { sub: 'admin@example.com', org: 'micasa', role: 'admin', permissions });
}

async function mintCrmInitiatedState(env: ReturnType<typeof createTestEnv>, userSub = 'admin@example.com') {
  return createOAuthState(env, `svc:${userSub}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockGoogleExchangeAndProfile(opts: { exchangeOk: boolean; exchangeBody: unknown; exchangeStatus?: number; emailAddress?: string }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify(opts.exchangeBody), { status: opts.exchangeStatus ?? (opts.exchangeOk ? 200 : 400) });
      }
      if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: opts.emailAddress ?? 'micasacarehomeplus@gmail.com' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    })
  );
}

const FAKE_TOKEN_RESPONSE = {
  access_token: 'fake-gmail-access-token',
  refresh_token: 'fake-gmail-refresh-token',
  token_type: 'Bearer',
  expires_in: 3600,
  scope: 'https://www.googleapis.com/auth/gmail.send'
};

describe('GET /api/gmail/oauth/callback', () => {
  it('stores the connection and redirects to CRM Integration Health with no secrets in the URL', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });

    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=fake-auth-code-xyz`, { redirect: 'manual' }), env);

    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location).toBe('https://crm.test.example.com/integration-health.html?gmail=connected');
    expect(location).not.toMatch(/fake-gmail-access-token|fake-gmail-refresh-token|fake-auth-code/);

    const repo = new GmailTokenRepository(env);
    const senderEmail = await repo.getActiveSenderEmail();
    expect(senderEmail).toBe('micasacarehomeplus@gmail.com');
    const connection = await repo.getConnection(senderEmail!);
    expect(connection?.bundle.refresh_token).toBe('fake-gmail-refresh-token'); // decrypted read-back proves it was actually stored

    const rawRow = await env.DB.prepare(`SELECT encrypted_token_bundle FROM gmail_connections WHERE sender_email = ?`).bind(senderEmail).first<{ encrypted_token_bundle: string }>();
    expect(rawRow?.encrypted_token_bundle).toBeTruthy();
    expect(rawRow?.encrypted_token_bundle).not.toContain('fake-gmail-refresh-token');
  });

  it('records gmail_sender_connected on first connect and gmail_sender_reconnected on a second connect', async () => {
    const env = testEnvWithCrm();
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });

    const state1 = await mintCrmInitiatedState(env);
    await app.fetch(req(`/api/gmail/oauth/callback?state=${state1}&code=code-1`, { redirect: 'manual' }), env);
    const state2 = await mintCrmInitiatedState(env);
    await app.fetch(req(`/api/gmail/oauth/callback?state=${state2}&code=code-2`, { redirect: 'manual' }), env);

    const connectedEvent = await env.DB.prepare(`SELECT action FROM audit_log WHERE action = 'gmail_sender_connected'`).first();
    const reconnectedEvent = await env.DB.prepare(`SELECT action FROM audit_log WHERE action = 'gmail_sender_reconnected'`).first();
    expect(connectedEvent).toBeTruthy();
    expect(reconnectedEvent).toBeTruthy();
  });

  it('rejects a request with no state parameter at all', async () => {
    const env = testEnvWithCrm();
    const res = await app.fetch(req('/api/gmail/oauth/callback?code=abc', { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=state_missing');
  });

  it('rejects an unknown/never-minted state', async () => {
    const env = testEnvWithCrm();
    const res = await app.fetch(req('/api/gmail/oauth/callback?state=not-a-real-state&code=abc', { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=state_missing');
  });

  it('rejects a state minted for a different flow (not svc:-prefixed)', async () => {
    const env = testEnvWithCrm();
    const state = await createOAuthState(env, 'staff-user-id-123');
    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=state_missing');
  });

  it('rejects an expired state', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    await env.DB.prepare(`UPDATE oauth_state SET expires_at = ? WHERE state = ?`).bind(Date.now() - 1000, state).run();
    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=state_expired');
  });

  it('rejects a reused (already-consumed) state — single-use enforcement', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });

    const first = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(first.headers.get('location')).toContain('gmail=connected');

    const second = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(second.headers.get('location')).toContain('reason=state_reused');
  });

  it('rejects a missing authorization code', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=missing_params');
  });

  it('handles Google denying consent (error= param, no code) safely — consumes state, stores nothing', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&error=access_denied`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('reason=google_access_denied');

    const repo = new GmailTokenRepository(env);
    expect(await repo.getActiveSenderEmail()).toBeNull();

    // State was consumed — can't be replayed.
    const replay = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(replay.headers.get('location')).toContain('reason=state_reused');
  });

  it('handles a token-exchange failure safely — redirects with a safe reason, never the raw Google error body, and stores nothing', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: false, exchangeStatus: 400, exchangeBody: { error: 'invalid_grant', error_description: 'This code has expired secret-detail-xyz' } });

    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location).toContain('reason=exchange_failed');
    expect(location).not.toMatch(/secret-detail-xyz|invalid_grant/);

    const repo = new GmailTokenRepository(env);
    expect(await repo.getActiveSenderEmail()).toBeNull();
  });

  it('rejects when Google omits refresh_token, and stores nothing', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: { ...FAKE_TOKEN_RESPONSE, refresh_token: undefined } });

    const res = await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);
    expect(res.headers.get('location')).toContain('reason=no_refresh_token');
    const repo = new GmailTokenRepository(env);
    expect(await repo.getActiveSenderEmail()).toBeNull();
  });

  it('ignores any attempt to override the return destination via a query parameter', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });

    const res = await app.fetch(
      req(`/api/gmail/oauth/callback?state=${state}&code=abc&redirect_uri=https://evil.example.com`, { redirect: 'manual' }),
      env
    );
    expect(res.headers.get('location')).toBe('https://crm.test.example.com/integration-health.html?gmail=connected');
  });

  it('logs safe diagnostics only — never the authorization code, access token, or refresh token', async () => {
    const env = testEnvWithCrm();
    const state = await mintCrmInitiatedState(env);
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=super-secret-auth-code`, { redirect: 'manual' }), env);

    const allLoggedText = [...logSpy.mock.calls, ...errorSpy.mock.calls].map(args => JSON.stringify(args)).join('\n');
    expect(allLoggedText).not.toMatch(/super-secret-auth-code|fake-gmail-access-token|fake-gmail-refresh-token/);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('POST /internal/gmail/oauth/authorize-url', () => {
  it('rejects a caller without finance.gmail.oauth.connect', async () => {
    const env = testEnvWithCrm();
    const t = await mintServiceAssertion(env, ['finance.gmail.test']);
    const res = await app.fetch(req('/internal/gmail/oauth/authorize-url', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('accepts a caller with finance.gmail.oauth.connect and mints a real svc:-prefixed state', async () => {
    const env = testEnvWithCrm();
    const t = await mintServiceAssertion(env, ['finance.gmail.oauth.connect']);
    const res = await app.fetch(req('/internal/gmail/oauth/authorize-url', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; url: string };
    expect(body.status).toBe('ok');
    const url = new URL(body.url);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const state = url.searchParams.get('state')!;
    const row = await env.DB.prepare(`SELECT user_id FROM oauth_state WHERE state = ?`).bind(state).first<{ user_id: string }>();
    expect(row?.user_id).toBe('svc:admin@example.com');
  });

  it('reports not_configured when Gmail OAuth client credentials are unset', async () => {
    const env = testEnvWithCrm();
    env.GMAIL_CLIENT_ID = '';
    const t = await mintServiceAssertion(env, ['finance.gmail.oauth.connect']);
    const res = await app.fetch(req('/internal/gmail/oauth/authorize-url', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('not_configured');
  });
});

describe('POST /internal/gmail/oauth/disconnect', () => {
  it('rejects a caller without finance.gmail.oauth.disconnect', async () => {
    const env = testEnvWithCrm();
    const t = await mintServiceAssertion(env, ['finance.gmail.test']);
    const res = await app.fetch(req('/internal/gmail/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('deletes the stored connection, best-effort revokes at Google, and audits gmail_sender_disconnected', async () => {
    const env = testEnvWithCrm();
    mockGoogleExchangeAndProfile({ exchangeOk: true, exchangeBody: FAKE_TOKEN_RESPONSE });
    const state = await mintCrmInitiatedState(env);
    await app.fetch(req(`/api/gmail/oauth/callback?state=${state}&code=abc`, { redirect: 'manual' }), env);

    const revokeFetch = vi.fn(async (url: string) => {
      if (url.includes('oauth2.googleapis.com/revoke')) return new Response('', { status: 200 });
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal('fetch', revokeFetch);

    const t = await mintServiceAssertion(env, ['finance.gmail.oauth.disconnect']);
    const res = await app.fetch(req('/internal/gmail/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    expect((await res.json()) as { success: boolean }).toEqual({ success: true });
    expect(revokeFetch).toHaveBeenCalledTimes(1);

    const repo = new GmailTokenRepository(env);
    expect(await repo.getActiveSenderEmail()).toBeNull();

    const event = await env.DB.prepare(`SELECT action FROM audit_log WHERE action = 'gmail_sender_disconnected'`).first();
    expect(event).toBeTruthy();
  });

  it('reports success (no-op) when already disconnected', async () => {
    const env = testEnvWithCrm();
    const t = await mintServiceAssertion(env, ['finance.gmail.oauth.disconnect']);
    const res = await app.fetch(req('/internal/gmail/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; message?: string };
    expect(body.success).toBe(true);
    expect(body.message).toBe('Already disconnected.');
  });
});
