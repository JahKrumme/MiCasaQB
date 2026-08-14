// Public callback for the "Connect Gmail Sender" OAuth flow — Google
// redirects the Admin's browser directly here, so this can NOT live under
// /internal (that router blanket-requires a signed service assertion no
// browser redirect can carry — see src/middleware/internalAuth.ts). Mirrors
// routeCrmInitiatedCallback in src/routes/qbo.ts, minus the staff-session
// fallback branch: unlike QuickBooks, Gmail connect only ever originates
// from the CRM (POST /internal/gmail/oauth/authorize-url), so every state
// this route will ever see is 'svc:'-prefixed.
import { Hono } from 'hono';
import type { AppEnv } from '../honoTypes';
import { getBaseUrl } from '../lib/baseUrl';
import { validateAndConsumeOAuthState } from '../lib/oauthState';
import { exchangeCodeForGmailTokens, GmailOAuthError } from '../lib/gmailOAuth';
import { GmailTokenRepository } from '../lib/gmailTokenRepository';
import { fetchGmailProfileWithAccessToken } from '../lib/gmail';
import { recordAuditEvent } from '../lib/auditLog';

export const gmailOAuthRoutes = new Hono<AppEnv>();

export function gmailCallbackUrl(baseUrl: string): string {
  return `${baseUrl}/api/gmail/oauth/callback`;
}

// Safe diagnostic logging only — never the authorization code, tokens, or
// client secret. Same discipline as qbo.ts's logCallback.
function logCallback(event: string, details?: Record<string, unknown>): void {
  console.log('[GMAIL OAUTH CALLBACK]', event, details ?? {});
}

gmailOAuthRoutes.get('/oauth/callback', async c => {
  logCallback('callback_reached');

  const callbackState = c.req.query('state');
  const googleError = c.req.query('error');
  const crmBaseUrl = (c.env.CRM_BASE_URL || '').replace(/\/+$/, '');
  const redirectBase = crmBaseUrl ? `${crmBaseUrl}/integration-health.html` : '/index.html';

  const stateRow = callbackState
    ? await c.env.DB.prepare(`SELECT user_id FROM oauth_state WHERE state = ?`).bind(callbackState).first<{ user_id: string }>()
    : null;

  if (!stateRow?.user_id.startsWith('svc:')) {
    logCallback('unrecognized_state');
    return c.redirect(`${redirectBase}?gmail=error&reason=state_missing`, 302);
  }
  const stateUserId = stateRow.user_id;

  // Google's own consent-denial (or any other authorization-step error)
  // redirect — never a code in this case. Still consume the state so it
  // can't be replayed.
  if (googleError) {
    await validateAndConsumeOAuthState(c.env, callbackState, callbackState, stateUserId);
    logCallback('google_denied', { error: googleError });
    return c.redirect(`${redirectBase}?gmail=error&reason=google_${googleError}`, 302);
  }

  const stateResult = await validateAndConsumeOAuthState(c.env, callbackState, callbackState, stateUserId);
  logCallback('state_validation', { valid: stateResult.ok, reason: stateResult.ok ? undefined : stateResult.reason });
  if (!stateResult.ok) {
    return c.redirect(`${redirectBase}?gmail=error&reason=state_${stateResult.reason}`, 302);
  }

  const code = c.req.query('code');
  if (!code) {
    return c.redirect(`${redirectBase}?gmail=error&reason=missing_params`, 302);
  }

  let refreshToken: string;
  let tokenType: string;
  let scope: string;
  let senderEmail: string;
  try {
    const tokenResponse = await exchangeCodeForGmailTokens(c.env, code, gmailCallbackUrl(getBaseUrl(c)));
    logCallback('token_exchange_status', { ok: true });
    if (!tokenResponse.refresh_token) {
      // Shouldn't happen given access_type=offline&prompt=consent, but fail
      // closed rather than silently keep whatever connection (or lack of
      // one) already existed.
      logCallback('no_refresh_token_returned');
      return c.redirect(`${redirectBase}?gmail=error&reason=no_refresh_token`, 302);
    }
    refreshToken = tokenResponse.refresh_token;
    tokenType = tokenResponse.token_type;
    scope = tokenResponse.scope;
    // Verified using the access token from this exchange directly — before
    // anything is persisted — so a bad exchange never writes an unverified
    // connection row.
    senderEmail = (await fetchGmailProfileWithAccessToken(tokenResponse.access_token)).emailAddress;
  } catch (e) {
    logCallback('token_exchange_or_profile_failed', { message: e instanceof GmailOAuthError ? e.errorCode ?? 'unknown' : 'unknown' });
    return c.redirect(`${redirectBase}?gmail=error&reason=exchange_failed`, 302);
  }

  const repo = new GmailTokenRepository(c.env);
  const hadExistingConnection = (await repo.getActiveSenderEmail()) != null;
  await repo.upsertConnection(senderEmail, { refresh_token: refreshToken, token_type: tokenType, scope });

  logCallback('tokens_stored', { senderEmail });

  await recordAuditEvent(c.env, {
    actor: null,
    action: hadExistingConnection ? 'gmail_sender_reconnected' : 'gmail_sender_connected',
    target: senderEmail,
    metadata: { callerEmail: stateUserId.slice('svc:'.length), senderEmail }
  });

  return c.redirect(`${redirectBase}?gmail=connected`, 302);
});
