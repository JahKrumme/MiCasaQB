// Multi-company QuickBooks — Stage 1. Covers the TokenRepository/
// resolveConnection/duplicate-detection/reconnect/disconnect behaviors
// added by migrations/0010_multi_connection.sql. See test/qbo.callback.test.ts
// for the pre-existing single-connection callback coverage (kept passing
// unchanged) and test/oauthState.test.ts for the base state-validation
// coverage this extends.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { createOAuthState, validateAndConsumeOAuthState } from '../src/lib/oauthState';
import { TokenRepository, type TokenBundle } from '../src/lib/tokenRepository';

const BASE = 'https://test.example.com';

function req(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, init);
}

function testEnvWithCrm() {
  return createTestEnv({ CRM_BASE_URL: 'https://crm.test.example.com' });
}

function token(secret: string, permissions: string[], sub = 'admin@example.com') {
  return signTestAssertion(secret, { sub, org: 'micasa', role: 'admin', permissions });
}

function bundle(realmId: string, accessToken = 'access-token'): TokenBundle {
  const now = Date.now();
  return {
    access_token: accessToken,
    refresh_token: 'refresh-token',
    token_type: 'bearer',
    access_token_expires_at: now + 3600_000,
    refresh_token_expires_at: now + 100 * 24 * 60 * 60 * 1000,
    realm_id: realmId
  };
}

const FAKE_TOKEN_RESPONSE = {
  access_token: 'exchanged-access-token',
  refresh_token: 'exchanged-refresh-token',
  token_type: 'bearer',
  expires_in: 3600,
  x_refresh_token_expires_in: 8640000
};

function mockIntuitTokenExchange() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(FAKE_TOKEN_RESPONSE), { status: 200 })));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TokenRepository — multiple connections', () => {
  it('upsertConnection with a repeat connection_id updates the same row in place (reconnect preserves mapping)', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    const connectionId = 'conn-towanda';

    await repo.upsertConnection(connectionId, 'realm-A', 'entity-towanda', bundle('realm-A', 'v1'));
    await repo.upsertConnection(connectionId, 'realm-A', 'entity-towanda', bundle('realm-A', 'v2'));

    const all = await repo.listConnections();
    expect(all.filter(c => c.connectionId === connectionId).length).toBe(1);
    const stored = await repo.getConnectionById(connectionId);
    expect(stored?.bundle.access_token).toBe('v2');
    expect(stored?.externalConnectionKey).toBe('entity-towanda');
  });

  it('lists two independent connections without either leaking into the other', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', 'entity-towanda', bundle('realm-A', 'towanda-token'));
    await repo.upsertConnection('conn-tyler', 'realm-B', 'entity-tyler', bundle('realm-B', 'tyler-token'));

    const towanda = await repo.getConnectionById('conn-towanda');
    const tyler = await repo.getConnectionById('conn-tyler');
    expect(towanda?.bundle.access_token).toBe('towanda-token');
    expect(tyler?.bundle.access_token).toBe('tyler-token');
    expect(towanda?.realmId).not.toBe(tyler?.realmId);

    const active = await repo.listActiveConnections();
    expect(active.map(c => c.connectionId).sort()).toEqual(['conn-towanda', 'conn-tyler']);
  });

  it('markDisconnected clears the encrypted token columns but preserves the row (no hard delete)', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));

    await repo.markDisconnected('conn-1');

    const row = await env.DB.prepare(`SELECT * FROM qbo_connections WHERE connection_id = ?`).bind('conn-1').first<Record<string, unknown>>();
    expect(row).toBeTruthy(); // row survives — audit history preserved
    expect(row?.status).toBe('disconnected');
    expect(row?.encrypted_token_bundle).toBeNull();
    expect(row?.encryption_iv).toBeNull();
    expect(await repo.getConnectionById('conn-1')).toBeNull(); // decrypt path correctly reports "not usable"
  });

  it('the DB itself refuses two simultaneously-connected rows for the same realm_id', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-1', 'realm-shared', null, bundle('realm-shared'));

    await expect(env.DB.prepare(
      `INSERT INTO qbo_connections (connection_id, realm_id, encrypted_token_bundle, encryption_iv, key_version, access_token_expires_at, token_version, status, connected_at, created_at, updated_at)
       VALUES ('conn-2', 'realm-shared', 'x', 'x', 1, 0, 1, 'connected', 0, 0, 0)`
    ).run()).rejects.toThrow();
  });

  it('reconnecting after a clean disconnect (a genuinely disconnected row) does not collide with the unique-active-realm index', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    await repo.markDisconnected('conn-1');

    // Same connection_id reconnecting to the same realm — upsertConnection flips it back to connected.
    await repo.upsertConnection('conn-1', 'realm-1', null, bundle('realm-1', 'new-token'));
    const stored = await repo.getConnectionById('conn-1');
    expect(stored?.bundle.access_token).toBe('new-token');
  });
});

describe('GET /internal/connection-status — backward-compatible connection resolution', () => {
  it('reports not connected when zero connections exist (unchanged behavior)', async () => {
    const env = testEnvWithCrm();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(false);
  });

  it('auto-resolves when exactly one connection exists, with no X-Connection-Id header — the unchanged single-company behavior', async () => {
    const env = testEnvWithCrm();
    await new TokenRepository(env).upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(true);
  });

  it('with two connections and no explicit X-Connection-Id, reports not connected — never a silent fallback to "the first active connection"', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', null, bundle('realm-A'));
    await repo.upsertConnection('conn-tyler', 'realm-B', null, bundle('realm-B'));
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(false);
  });

  it('with two connections, an explicit X-Connection-Id resolves exactly that one', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', null, bundle('realm-A'));
    await repo.upsertConnection('conn-tyler', 'realm-B', null, bundle('realm-B'));
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t, 'X-Connection-Id': 'conn-tyler' } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(true);
  });

  it('rejects an unknown connection_id — never falls back to guessing', async () => {
    const env = testEnvWithCrm();
    await new TokenRepository(env).upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t, 'X-Connection-Id': 'does-not-exist' } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(false);
  });

  it('rejects a disconnected connection_id — a stale/revoked connection is never silently usable', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    await repo.markDisconnected('conn-1');
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.connectionHealth.view']);
    const res = await app.fetch(req('/internal/connection-status', { headers: { 'X-Service-Assertion': t, 'X-Connection-Id': 'conn-1' } }), env);
    const body = (await res.json()) as { connected: boolean };
    expect(body.connected).toBe(false);
  });
});

describe('GET /internal/connections(/:id) and POST .../test — read-only, never a QuickBooks write', () => {
  function mockCompanyInfo(name: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect((init?.method ?? 'GET').toUpperCase()).toBe('GET'); // CompanyInfo is always a read
        return new Response(JSON.stringify({ CompanyInfo: { CompanyName: name } }), { status: 200 });
      })
    );
  }

  it('lists connections with company names, never a token field', async () => {
    const env = testEnvWithCrm();
    await new TokenRepository(env).upsertConnection('conn-1', 'realm-1', 'entity-1', bundle('realm-1', 'super-secret-token'));
    mockCompanyInfo('Mi Casa Care Homes Towanda LLC');
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.integrations.manage']);
    const res = await app.fetch(req('/internal/connections', { headers: { 'X-Service-Assertion': t } }), env);
    const raw = await res.text();
    expect(raw).not.toContain('super-secret-token');
    const body = JSON.parse(raw) as { data: { connectionId: string; companyName: string }[] };
    expect(body.data[0]?.companyName).toBe('Mi Casa Care Homes Towanda LLC');
  });

  it('is forbidden without finance.integrations.manage', async () => {
    const env = testEnvWithCrm();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.customers.view']);
    const res = await app.fetch(req('/internal/connections', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('GET /internal/connections/:id returns 404 for an unknown connection', async () => {
    const env = testEnvWithCrm();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.integrations.manage']);
    const res = await app.fetch(req('/internal/connections/does-not-exist', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(404);
  });

  it('POST .../test succeeds via a read-only CompanyInfo call and never mutates QuickBooks', async () => {
    const env = testEnvWithCrm();
    await new TokenRepository(env).upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    mockCompanyInfo('Mi Casa Care Homes Towanda LLC');
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.integrations.manage']);
    const res = await app.fetch(req('/internal/connections/conn-1/test', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { companyName: string } };
    expect(body.data.companyName).toBe('Mi Casa Care Homes Towanda LLC');
  });

  it('POST .../test on a failed CompanyInfo call records a safe failure marker, never throws', async () => {
    const env = testEnvWithCrm();
    await new TokenRepository(env).upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('server error', { status: 500 })));
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.integrations.manage']);
    const res = await app.fetch(req('/internal/connections/conn-1/test', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(502);
    const row = await env.DB.prepare(`SELECT last_failure_at FROM qbo_connections WHERE connection_id = 'conn-1'`).first<{ last_failure_at: number | null }>();
    expect(row?.last_failure_at).toBeTruthy();
  });
});

describe('OAuth state — connection-scoped fields round-trip safely', () => {
  it('carries connectionId/externalConnectionKey/returnUrl through to a successful validation', async () => {
    const env = testEnvWithCrm();
    const state = await createOAuthState(env, 'svc:admin@example.com', {
      connectionId: 'conn-towanda',
      externalConnectionKey: 'entity-towanda',
      returnUrl: 'https://crm.test.example.com/integrations.html'
    });
    const result = await validateAndConsumeOAuthState(env, state, state, 'svc:admin@example.com');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connectionId).toBe('conn-towanda');
      expect(result.externalConnectionKey).toBe('entity-towanda');
      expect(result.returnUrl).toBe('https://crm.test.example.com/integrations.html');
    }
  });

  it('an expired connection-scoped state is rejected exactly like the base case', async () => {
    const env = testEnvWithCrm();
    const state = await createOAuthState(env, 'svc:admin@example.com', { connectionId: 'conn-1' });
    await env.DB.prepare('UPDATE oauth_state SET expires_at = ? WHERE state = ?').bind(Date.now() - 1000, state).run();
    const result = await validateAndConsumeOAuthState(env, state, state, 'svc:admin@example.com');
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('a tampered state value (not the one that was minted) is rejected', async () => {
    const env = testEnvWithCrm();
    await createOAuthState(env, 'svc:admin@example.com', { connectionId: 'conn-1' });
    const result = await validateAndConsumeOAuthState(env, 'guessed-state-value', 'guessed-state-value', 'svc:admin@example.com');
    expect(result).toEqual({ ok: false, reason: 'missing' });
  });
});

describe('Duplicate QuickBooks company protection (Part 10)', () => {
  it('connecting the same realm under a different connection_id redirects to a duplicate-review outcome instead of remapping', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-shared', 'entity-towanda', bundle('realm-shared'));

    const state = await createOAuthState(env, 'svc:admin@example.com', { connectionId: 'conn-tyler', externalConnectionKey: 'entity-tyler' });
    mockIntuitTokenExchange();

    const res = await app.fetch(req(`/api/qbo/callback?state=${state}&code=abc&realmId=realm-shared`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location).toContain('qbo=duplicate');
    expect(location).toContain('existingConnectionId=conn-towanda');
    expect(location).toContain('connectionId=conn-tyler');

    // The original Towanda connection is untouched.
    const towanda = await repo.getConnectionById('conn-towanda');
    expect(towanda?.bundle.access_token).not.toBe('exchanged-access-token');
    // No new row was created for the rejected attempt.
    expect(await repo.getConnectionById('conn-tyler')).toBeNull();
  });

  it('reconnecting the SAME connection_id to the SAME realm is allowed (not treated as a duplicate)', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-shared', 'entity-towanda', bundle('realm-shared', 'old-token'));

    const state = await createOAuthState(env, 'svc:admin@example.com', { connectionId: 'conn-towanda', externalConnectionKey: 'entity-towanda' });
    mockIntuitTokenExchange();

    const res = await app.fetch(req(`/api/qbo/callback?state=${state}&code=abc&realmId=realm-shared`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('qbo=connected');

    const towanda = await repo.getConnectionById('conn-towanda');
    expect(towanda?.bundle.access_token).toBe('exchanged-access-token'); // reconnect actually updated the row
  });

  it('connecting a brand-new realm under a brand-new connection_id succeeds normally (no duplicate)', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', 'entity-towanda', bundle('realm-A'));

    const state = await createOAuthState(env, 'svc:admin@example.com', { connectionId: 'conn-tyler', externalConnectionKey: 'entity-tyler' });
    mockIntuitTokenExchange();

    const res = await app.fetch(req(`/api/qbo/callback?state=${state}&code=abc&realmId=realm-B`, { redirect: 'manual' }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('qbo=connected');
    expect(res.headers.get('location')).toContain('connectionId=conn-tyler');

    const tyler = await repo.getConnectionById('conn-tyler');
    expect(tyler?.realmId).toBe('realm-B');
    const towanda = await repo.getConnectionById('conn-towanda');
    expect(towanda?.realmId).toBe('realm-A'); // untouched
  });
});

describe('POST /internal/oauth/disconnect — connection-scoped', () => {
  it('with an explicit connectionId, disconnects exactly that connection and no other', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', null, bundle('realm-A'));
    await repo.upsertConnection('conn-tyler', 'realm-B', null, bundle('realm-B'));

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.oauth.disconnect']);
    const res = await app.fetch(
      req('/internal/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionId: 'conn-towanda' }) }),
      env
    );
    expect(res.status).toBe(200);

    expect(await repo.getConnectionById('conn-towanda')).toBeNull();
    expect(await repo.getConnectionById('conn-tyler')).not.toBeNull(); // Tyler unaffected — no cross-company disconnect
  });

  it('rejects an unknown connectionId with 404 rather than silently succeeding', async () => {
    const env = testEnvWithCrm();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.oauth.disconnect']);
    const res = await app.fetch(
      req('/internal/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionId: 'does-not-exist' }) }),
      env
    );
    expect(res.status).toBe(404);
  });

  // Stage 3 (Part 58 re-grep audit) caught this route silently falling back
  // to TokenRepository.getActiveRealmId() — "whichever connection was
  // updated most recently" — when no connectionId is sent, despite this
  // route's own comment claiming it already deferred to
  // requireConnectedRealm's fail-closed resolution. With 2+ connections,
  // that meant an ambiguous disconnect request could silently disconnect
  // the WRONG company. Fixed to genuinely use requireConnectedRealm.
  it('with no connectionId and 2+ connections, never disconnects an arbitrary one — neither connection is touched', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-towanda', 'realm-A', null, bundle('realm-A'));
    await repo.upsertConnection('conn-tyler', 'realm-B', null, bundle('realm-B'));

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.oauth.disconnect']);
    const res = await app.fetch(
      req('/internal/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
      env
    );
    expect(res.status).toBe(200);
    expect(await repo.getConnectionById('conn-towanda')).not.toBeNull();
    expect(await repo.getConnectionById('conn-tyler')).not.toBeNull();
  });

  it('with no connectionId and exactly one connection, disconnects it (unchanged legacy behavior)', async () => {
    const env = testEnvWithCrm();
    const repo = new TokenRepository(env);
    await repo.upsertConnection('conn-1', 'realm-1', null, bundle('realm-1'));

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.oauth.disconnect']);
    const res = await app.fetch(
      req('/internal/oauth/disconnect', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
      env
    );
    expect(res.status).toBe(200);
    const connection = await repo.getConnectionById('conn-1');
    expect(connection).toBeNull();
  });
});
