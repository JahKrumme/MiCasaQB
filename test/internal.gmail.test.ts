// Gmail test-send verification (see docs/INTEGRATION_HEALTH.md in the CRM
// repo) — backs the CRM's Admin-only "Send test email" action on
// Integration Health. Never sends a real email in these tests: Gmail's
// OAuth token endpoint and the Gmail API send endpoint are both mocked via
// a stubbed global fetch, exactly like every other QuickBooks/Groq test in
// this suite.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { listAuditLog } from '../src/lib/auditLog';

const BASE = 'https://test.example.com/internal';

function req(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, init);
}

function token(secret: string, permissions: string[], sub = 'admin@example.com') {
  return signTestAssertion(secret, { sub, org: 'micasa', role: 'admin', permissions });
}

function mockGmailSuccess(messageId = 'msg-abc123') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
      }
      if (url.includes('gmail.googleapis.com')) {
        return new Response(JSON.stringify({ id: messageId, threadId: 'thread-1' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /internal/gmail/identity', () => {
  it('is forbidden without finance.gmail.test', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/gmail/identity', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('returns 503 not_configured without calling fetch when Gmail credentials are missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv({ GMAIL_CLIENT_ID: undefined, GMAIL_CLIENT_SECRET: undefined, GMAIL_REFRESH_TOKEN: undefined });
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(req('/gmail/identity', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the authorized account email address and never calls the send endpoint', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
      if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response(JSON.stringify({ emailAddress: 'elijahkrumme@gmail.com' }), { status: 200 });
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(req('/gmail/identity', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { configured: boolean; emailAddress: string };
    expect(body.configured).toBe(true);
    expect(body.emailAddress).toBe('elijahkrumme@gmail.com');
    // Never a call to the messages/send endpoint — this route sends nothing.
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('messages/send'))).toBe(false);
  });

  it('returns 502 auth_failed when the token refresh itself fails, without ever attempting to send', async () => {
    const fetchMock = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(req('/gmail/identity', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { configured: boolean; errorCategory: string };
    expect(body.configured).toBe(false);
    expect(body.errorCategory).toBe('auth_failed');
  });
});

describe('POST /internal/gmail/test-send', () => {
  it('is forbidden without finance.gmail.test', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@example.com' }) }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('rejects an invalid recipient email without ever calling Gmail', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'not-an-email' }) }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; errorCategory: string };
    expect(body.success).toBe(false);
    expect(body.errorCategory).toBe('invalid_recipient');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a missing recipient email', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('returns 503 with errorCategory "not_configured" when Gmail credentials are missing, without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv({ GMAIL_CLIENT_ID: undefined, GMAIL_CLIENT_SECRET: undefined, GMAIL_REFRESH_TOKEN: undefined });
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@example.com' }) }),
      env
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { success: boolean; errorCategory: string };
    expect(body.errorCategory).toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the fixed test message, returns the real Gmail message id, and records a safe audit event (no token, no body)', async () => {
    mockGmailSuccess('msg-real-id-1');
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test'], 'admin@micasacarehomes.example');
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@micasacarehomes.example' }) }),
      env
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toMatch(/fake-access-token|access_token|refresh_token/i);
    const body = JSON.parse(raw) as { success: boolean; messageId: string | null };
    expect(body.success).toBe(true);
    expect(body.messageId).toBe('msg-real-id-1');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_test_send_succeeded');
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry)).not.toMatch(/fake-access-token|This is a test message/);
  });

  it('reports which Gmail account is actually authorized (authorizedEmail), and records it on the audit event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response(JSON.stringify({ emailAddress: 'micasacarehomeplus@gmail.com' }), { status: 200 });
        if (url.includes('gmail.googleapis.com')) return new Response(JSON.stringify({ id: 'msg-id-1', threadId: 'thread-1' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@micasacarehomes.example' }) }),
      env
    );
    const body = (await res.json()) as { success: boolean; authorizedEmail: string | null };
    expect(body.success).toBe(true);
    expect(body.authorizedEmail).toBe('micasacarehomeplus@gmail.com');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_test_send_succeeded') as unknown as { metadata_json?: string } | undefined;
    expect(entry?.metadata_json || JSON.stringify(entry)).toContain('micasacarehomeplus@gmail.com');
  });

  it('still reports a successful send even if the profile identity lookup itself fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response('server error', { status: 500 });
        if (url.includes('gmail.googleapis.com')) return new Response(JSON.stringify({ id: 'msg-id-2', threadId: 'thread-1' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@micasacarehomes.example' }) }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; messageId: string; authorizedEmail: string | null };
    expect(body.success).toBe(true);
    expect(body.messageId).toBe('msg-id-2');
    expect(body.authorizedEmail).toBeNull();
  });

  it('returns 502 with errorCategory "send_failed" when the Gmail API rejects the send, and records a failure audit event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 });
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@example.com' }) }),
      env
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { success: boolean; errorCategory: string };
    expect(body.success).toBe(false);
    expect(body.errorCategory).toBe('send_failed');

    const log = await listAuditLog(env, 10);
    expect(log.some((e) => e.action === 'gmail_test_send_failed')).toBe(true);
  });

  it('returns 502 with errorCategory "auth_failed" when the Gmail token refresh itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'admin@example.com' }) }),
      env
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('auth_failed');
  });
});

describe('POST /internal/gmail/signing-link', () => {
  const validBody = { recipientEmail: 'signer@example.com', signerName: 'Jordan Signer', documentTitle: 'Offer Letter', signingUrl: 'https://mi-casa-crm.elijahkrumme.workers.dev/sign.html?token=abc123', expiresAtLabel: 'in 14 days' };

  it('is forbidden without finance.gmail.signingLink', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('rejects an invalid recipient email without ever calling Gmail', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, recipientEmail: 'not-an-email' }) }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('invalid_recipient');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a signing URL that is not https', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, signingUrl: 'http://insecure.example/sign' }) }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('invalid_signing_url');
  });

  it('returns 503 not_configured without calling fetch when Gmail credentials are missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv({ GMAIL_CLIENT_ID: undefined, GMAIL_CLIENT_SECRET: undefined, GMAIL_REFRESH_TOKEN: undefined });
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a real signing-link email, includes the URL in the body, and records a safe audit event', async () => {
    let capturedBody: string | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com')) {
          capturedBody = init?.body ? String(init.body) : null;
          return new Response(JSON.stringify({ id: 'msg-signing-1', threadId: 't1' }), { status: 200 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; messageId: string };
    expect(body.success).toBe(true);
    expect(body.messageId).toBe('msg-signing-1');
    expect(capturedBody).toBeTruthy();
    // The raw Gmail send request base64-encodes the message; decode enough
    // to confirm the real signing URL/title made it into the actual email
    // body, not just the response.
    const raw = JSON.parse(capturedBody!) as { raw: string };
    const decoded = atob(raw.raw.replace(/-/g, '+').replace(/_/g, '/'));
    expect(decoded).toContain(validBody.signingUrl);
    expect(decoded).toContain('Offer Letter');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_signing_link_sent');
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry)).not.toMatch(/signer@example\.com|token=abc123/);
  });

  it('returns 502 send_failed when the Gmail API rejects the send, and records a failure audit event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        return new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 });
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    const res = await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('send_failed');
    const log = await listAuditLog(env, 10);
    expect(log.some((e) => e.action === 'gmail_signing_link_failed')).toBe(true);
  });

  it('a reminder send uses a distinct subject line and is flagged in the audit event', async () => {
    let capturedBody: string | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com')) {
          capturedBody = init?.body ? String(init.body) : null;
          return new Response(JSON.stringify({ id: 'msg-reminder-1' }), { status: 200 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.signingLink']);
    await app.fetch(
      req('/gmail/signing-link', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, reminder: true }) }),
      env
    );
    const raw = JSON.parse(capturedBody!) as { raw: string };
    const decoded = atob(raw.raw.replace(/-/g, '+').replace(/_/g, '/'));
    expect(decoded).toContain('Reminder:');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_signing_link_sent');
    expect((entry as unknown as { metadata_json?: string })?.metadata_json || JSON.stringify(entry)).toContain('"reminder":true');
  });
});

describe('POST /internal/gmail/crm-invite', () => {
  const validBody = { recipientEmail: 'newhire@example.com', name: 'Jordan New', role: 'staff', activationUrl: 'https://mi-casa-crm.elijahkrumme.workers.dev/accept-invite.html?token=abc123', expiresAtLabel: 'August 15, 2026 at 5:00 PM CDT' };

  it('is forbidden without finance.gmail.crmInvite', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('rejects an invalid recipient email without ever calling Gmail', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, recipientEmail: 'not-an-email' }) }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('invalid_recipient');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an activation URL that is not https', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, activationUrl: 'http://insecure.example/accept' }) }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('invalid_activation_url');
  });

  it('returns 503 not_configured without calling fetch when Gmail credentials are missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = createTestEnv({ GMAIL_CLIENT_ID: undefined, GMAIL_CLIENT_SECRET: undefined, GMAIL_REFRESH_TOKEN: undefined });
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the invitation email, includes the activation link and role, and records a safe audit event (no token in the log)', async () => {
    let capturedBody: string | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response(JSON.stringify({ emailAddress: 'micasacarehomes@gmail.com' }), { status: 200 });
        if (url.includes('gmail.googleapis.com')) {
          capturedBody = init?.body ? String(init.body) : null;
          return new Response(JSON.stringify({ id: 'msg-invite-1', threadId: 't1' }), { status: 200 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; messageId: string };
    expect(body.success).toBe(true);
    expect(body.messageId).toBe('msg-invite-1');

    const raw = JSON.parse(capturedBody!) as { raw: string };
    const decoded = atob(raw.raw.replace(/-/g, '+').replace(/_/g, '/'));
    expect(decoded).toContain(validBody.activationUrl);
    expect(decoded).toContain('Staff');
    expect(decoded).toContain('Mi Casa');
    // The activation URL itself legitimately carries the raw invitation
    // token as a query param (same as signingUrl above) — what matters is
    // that the email's own PROSE never explains/names it as a concept,
    // i.e. never says "token" outside of that URL.
    const withoutUrl = decoded.replace(validBody.activationUrl, '');
    expect(withoutUrl.toLowerCase()).not.toContain('token');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_crm_invite_sent');
    expect(entry).toBeTruthy();
    expect(JSON.stringify(entry)).not.toMatch(/newhire@example\.com|token=abc123/);
  });

  it('reports which Gmail account the invitation was actually sent as (authorizedEmail)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response(JSON.stringify({ emailAddress: 'micasacarehomeplus@gmail.com' }), { status: 200 });
        if (url.includes('gmail.googleapis.com')) return new Response(JSON.stringify({ id: 'msg-invite-2', threadId: 't1' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    const body = (await res.json()) as { success: boolean; authorizedEmail: string | null };
    expect(body.success).toBe(true);
    expect(body.authorizedEmail).toBe('micasacarehomeplus@gmail.com');

    const log = await listAuditLog(env, 10);
    const entry = log.find((e) => e.action === 'gmail_crm_invite_sent') as unknown as { metadata_json?: string } | undefined;
    expect(entry?.metadata_json || JSON.stringify(entry)).toContain('micasacarehomeplus@gmail.com');
  });

  it('returns 502 send_failed when the Gmail API rejects the send, and records a failure audit event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        return new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 });
      })
    );
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.crmInvite']);
    const res = await app.fetch(
      req('/gmail/crm-invite', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) }),
      env
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { errorCategory: string };
    expect(body.errorCategory).toBe('send_failed');
    const log = await listAuditLog(env, 10);
    expect(log.some((e) => e.action === 'gmail_crm_invite_failed')).toBe(true);
  });
});

// getAccessToken() (src/lib/gmail.ts) now prefers a connected mailbox
// (gmail_connections, via the "Connect Gmail Sender" OAuth flow) over the
// legacy GMAIL_REFRESH_TOKEN static secret. These tests exercise that
// choke point through the public /gmail/test-send route so every existing
// call site's behavior is covered by the same assertion.
describe('getAccessToken() connected-mailbox precedence (via /gmail/test-send)', () => {
  async function seedConnection(env: ReturnType<typeof createTestEnv>, refreshToken: string) {
    const { GmailTokenRepository } = await import('../src/lib/gmailTokenRepository');
    await new GmailTokenRepository(env).upsertConnection('connected@example.com', {
      refresh_token: refreshToken,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/gmail.send'
    });
  }

  it('uses the connected mailbox refresh token, not GMAIL_REFRESH_TOKEN, once a connection exists', async () => {
    const env = createTestEnv(); // GMAIL_REFRESH_TOKEN is set by default in createTestEnv
    await seedConnection(env, 'connected-refresh-token-value');

    const usedRefreshTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          const body = new URLSearchParams(init.body as string);
          usedRefreshTokens.push(body.get('refresh_token')!);
          return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        }
        if (url.includes('gmail.googleapis.com')) return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'a@example.com' }) }),
      env
    );
    expect(res.status).toBe(200);
    // The route also does a best-effort getGmailProfile() call for
    // authorizedEmail after the send, so the token endpoint is hit twice —
    // both must use the connected mailbox's refresh token, never the legacy one.
    expect(usedRefreshTokens.length).toBeGreaterThan(0);
    expect(usedRefreshTokens.every(t => t === 'connected-refresh-token-value')).toBe(true);
    expect(usedRefreshTokens).not.toContain(env.GMAIL_REFRESH_TOKEN);
  });

  it('falls back to GMAIL_REFRESH_TOKEN when no mailbox has been connected', async () => {
    const env = createTestEnv({ GMAIL_REFRESH_TOKEN: 'legacy-refresh-token-value' });

    const usedRefreshTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          const body = new URLSearchParams(init.body as string);
          usedRefreshTokens.push(body.get('refresh_token')!);
          return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        }
        if (url.includes('gmail.googleapis.com')) return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'a@example.com' }) }),
      env
    );
    expect(res.status).toBe(200);
    expect(usedRefreshTokens.length).toBeGreaterThan(0);
    expect(usedRefreshTokens.every(t => t === 'legacy-refresh-token-value')).toBe(true);
  });

  it('does not fall back to the legacy secret once a connection exists — a real refresh failure on the connected mailbox is reported as-is', async () => {
    const env = createTestEnv(); // legacy GMAIL_REFRESH_TOKEN present but must be ignored
    await seedConnection(env, 'now-invalid-connected-refresh-token');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const res = await app.fetch(
      req('/gmail/test-send', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ recipientEmail: 'a@example.com' }) }),
      env
    );
    const body = (await res.json()) as { success: boolean; errorCategory: string };
    expect(body.success).toBe(false);
    expect(body.errorCategory).toBe('auth_failed');
  });

  it('/gmail/identity and /health/detailed report a connected mailbox even when GMAIL_REFRESH_TOKEN is unset', async () => {
    const env = createTestEnv({ GMAIL_REFRESH_TOKEN: undefined });
    await seedConnection(env, 'connected-refresh-token-value');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'fake-access-token' }), { status: 200 });
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) return new Response(JSON.stringify({ emailAddress: 'connected@example.com' }), { status: 200 });
        throw new Error(`Unexpected fetch to ${url}`);
      })
    );

    const identityToken = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.gmail.test']);
    const identityRes = await app.fetch(req('/gmail/identity', { headers: { 'X-Service-Assertion': identityToken } }), env);
    expect(identityRes.status).toBe(200);
    expect((await identityRes.json()) as { configured: boolean }).toMatchObject({ configured: true, emailAddress: 'connected@example.com' });

    const healthToken = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const healthRes = await app.fetch(req('/health/detailed', { headers: { 'X-Service-Assertion': healthToken } }), env);
    const healthBody = (await healthRes.json()) as { gmailConnected: boolean; gmailSenderEmail: string | null; gmailConfigured: boolean };
    expect(healthBody.gmailConnected).toBe(true);
    expect(healthBody.gmailSenderEmail).toBe('connected@example.com');
    expect(healthBody.gmailConfigured).toBe(true);
  });
});
