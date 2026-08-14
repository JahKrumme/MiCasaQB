import type { Env } from '../env';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

// Least-privilege: send-only, matching exactly what the app has ever needed.
// getGmailProfile() (gmail.ts) already works under this scope alone — see
// its own comment — so no broader identity scope (openid/email) is added.
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

export class GmailOAuthError extends Error {
  constructor(
    message: string,
    public readonly errorCode?: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'GmailOAuthError';
  }
}

export interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string; // only present on the authorization_code grant (and only when Google actually issues one — see prompt=consent below)
  token_type: string;
  expires_in: number;
  scope: string;
}

/**
 * access_type=offline + prompt=consent together guarantee a refresh_token
 * comes back on every Connect/Reconnect — not just the very first grant ever
 * made for this Google account + client. Without prompt=consent, Google
 * silently omits refresh_token on a repeat authorization, which is exactly
 * the kind of "reconnect silently doesn't actually fix anything" failure
 * this flow exists to prevent.
 */
export function buildGmailAuthorizeUrl(env: Env, redirectUri: string, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', env.GMAIL_CLIENT_ID || '');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GMAIL_SCOPE);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

/**
 * Extracts only the fields safe to log from a failed Google token response —
 * the standard OAuth `error`/`error_description` pair. Never surfaces the
 * raw response body: a malformed/non-JSON error page could echo back
 * request parameters (e.g. the authorization code) verbatim.
 */
async function safeErrorDetails(response: Response): Promise<{ error?: string; errorDescription?: string }> {
  try {
    const body = (await response.json()) as { error?: string; error_description?: string };
    return { error: body.error, errorDescription: body.error_description };
  } catch {
    return {};
  }
}

/**
 * Diagnostic logging for token-exchange/refresh failures. Logs only
 * shape/metadata — never the client secret, client id, authorization code,
 * tokens, OAuth state, or refresh token itself.
 */
function logTokenFailure(env: Env, status: number, details: { error?: string; errorDescription?: string }): void {
  console.error('[GMAIL OAUTH FAIL] token request failed', {
    status,
    error: details.error ?? 'unknown',
    errorDescription: details.errorDescription ?? 'none',
    hasClientId: Boolean(env.GMAIL_CLIENT_ID),
    hasClientSecret: Boolean(env.GMAIL_CLIENT_SECRET)
  });
}

async function postToken(env: Env, body: URLSearchParams): Promise<GoogleTokenResponse> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
  } catch {
    throw new GmailOAuthError('Network error contacting Google');
  }

  if (!response.ok) {
    const details = await safeErrorDetails(response);
    logTokenFailure(env, response.status, details);
    throw new GmailOAuthError('Gmail token request failed', details.error, response.status);
  }

  return (await response.json()) as GoogleTokenResponse;
}

export async function exchangeCodeForGmailTokens(env: Env, code: string, redirectUri: string): Promise<GoogleTokenResponse> {
  return postToken(
    env,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: env.GMAIL_CLIENT_ID || '',
      client_secret: env.GMAIL_CLIENT_SECRET || ''
    })
  );
}

/** Refreshes an access token from a stored refresh token — the DB-connection equivalent of the legacy static-secret refresh in gmail.ts. */
export async function refreshGmailAccessToken(env: Env, refreshToken: string): Promise<GoogleTokenResponse> {
  return postToken(
    env,
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: env.GMAIL_CLIENT_ID || '',
      client_secret: env.GMAIL_CLIENT_SECRET || ''
    })
  );
}

export async function revokeGmailToken(token: string): Promise<void> {
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString()
    });
  } catch {
    // Best-effort — disconnect should still remove the local record even if
    // Google's revoke endpoint is unreachable.
  }
}
