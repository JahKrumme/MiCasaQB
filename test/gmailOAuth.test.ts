import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestEnv } from './helpers/testEnv';
import { buildGmailAuthorizeUrl, exchangeCodeForGmailTokens, refreshGmailAccessToken, revokeGmailToken, GmailOAuthError } from '../src/lib/gmailOAuth';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REDIRECT_URI = 'https://qb-assistant.elijahkrumme.workers.dev/api/gmail/oauth/callback';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function successResponse() {
  return new Response(
    JSON.stringify({
      access_token: 'brand-new-access-token',
      refresh_token: 'brand-new-refresh-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/gmail.send'
    }),
    { status: 200 }
  );
}

describe('buildGmailAuthorizeUrl', () => {
  it('requests only the gmail.send scope, offline access, and forced consent', () => {
    const env = createTestEnv({ GMAIL_CLIENT_ID: 'my-gmail-client-id' });
    const url = new URL(buildGmailAuthorizeUrl(env, REDIRECT_URI, 'state-abc'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('my-gmail-client-id');
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.send');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('state')).toBe('state-abc');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
  });
});

describe('exchangeCodeForGmailTokens', () => {
  it('POSTs to the official Google token endpoint exactly once', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(successResponse());

    await exchangeCodeForGmailTokens(env, 'auth-code-123', REDIRECT_URI);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toBe(TOKEN_URL);
  });

  it('sends client_id/client_secret/code/redirect_uri/grant_type in the form body — not HTTP Basic', async () => {
    const env = createTestEnv({ GMAIL_CLIENT_ID: 'my-client-id', GMAIL_CLIENT_SECRET: 'my-client-secret' });
    fetchMock.mockResolvedValue(successResponse());

    await exchangeCodeForGmailTokens(env, 'auth-code-123', REDIRECT_URI);

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers['Authorization']).toBeUndefined();
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('auth-code-123');
    expect(body.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(body.get('client_id')).toBe('my-client-id');
    expect(body.get('client_secret')).toBe('my-client-secret');
  });

  it('throws a GmailOAuthError with the invalid_grant code on a failed exchange', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Bad code' }), { status: 400 }));

    const err = await exchangeCodeForGmailTokens(env, 'auth-code-123', REDIRECT_URI).catch(e => e);
    expect(err).toBeInstanceOf(GmailOAuthError);
    expect((err as GmailOAuthError).errorCode).toBe('invalid_grant');
    expect((err as GmailOAuthError).status).toBe(400);
  });

  it('logs only safe diagnostic fields on failure — never secrets or the authorization code', async () => {
    const env = createTestEnv({ GMAIL_CLIENT_ID: 'super-secret-client-id', GMAIL_CLIENT_SECRET: 'super-secret-client-secret' });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Authorization code expired' }), { status: 400 }));

    await expect(exchangeCodeForGmailTokens(env, 'top-secret-auth-code', REDIRECT_URI)).rejects.toThrow();

    const loggedText = JSON.stringify(consoleErrorSpy.mock.calls.flat());
    expect(loggedText).toContain('invalid_grant');
    expect(loggedText).toMatch(/"hasClientId":true/);
    expect(loggedText).toMatch(/"hasClientSecret":true/);
    expect(loggedText).not.toContain('super-secret-client-id');
    expect(loggedText).not.toContain('super-secret-client-secret');
    expect(loggedText).not.toContain('top-secret-auth-code');
  });
});

describe('refreshGmailAccessToken', () => {
  it('sends grant_type=refresh_token with the stored refresh token and the app client credentials', async () => {
    const env = createTestEnv({ GMAIL_CLIENT_ID: 'my-client-id', GMAIL_CLIENT_SECRET: 'my-client-secret' });
    fetchMock.mockResolvedValue(successResponse());

    await refreshGmailAccessToken(env, 'stored-refresh-token-value');

    const [, init] = fetchMock.mock.calls[0]!;
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('stored-refresh-token-value');
    expect(body.get('client_id')).toBe('my-client-id');
    expect(body.get('client_secret')).toBe('my-client-secret');
  });

  it('surfaces unauthorized_client distinctly from invalid_grant', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized_client' }), { status: 401 }));

    const err = await refreshGmailAccessToken(env, 'refresh-token').catch(e => e);
    expect(err).toBeInstanceOf(GmailOAuthError);
    expect((err as GmailOAuthError).errorCode).toBe('unauthorized_client');
  });
});

describe('revokeGmailToken', () => {
  it('POSTs the token to the revoke endpoint', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    await revokeGmailToken('some-refresh-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://oauth2.googleapis.com/revoke');
    const body = new URLSearchParams(init.body as string);
    expect(body.get('token')).toBe('some-refresh-token');
  });

  it('never throws even when the network call fails — best-effort only', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    await expect(revokeGmailToken('some-refresh-token')).resolves.toBeUndefined();
  });
});
