// Billing profile CRUD + the daily-rate/flat_monthly/manual-aware
// /invoices/prepare and /invoices/create paths added on top of the
// pre-existing flat-rate-only Finance routes (see billingCalculator.ts,
// billingProfiles.ts). Same helpers/patterns as test/internal.finance.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { TokenRepository, type TokenBundle } from '../src/lib/tokenRepository';
import { listAuditLog } from '../src/lib/auditLog';
import { sha256Hex } from '../src/lib/crypto';

const BASE = 'https://test.example.com/internal';

function req(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, init);
}

async function connectRealm(env: ReturnType<typeof createTestEnv>) {
  const realmId = `realm-${crypto.randomUUID()}`;
  const now = Date.now();
  const bundle: TokenBundle = {
    access_token: 'fake-access-token',
    refresh_token: 'fake-refresh-token',
    token_type: 'bearer',
    access_token_expires_at: now + 3600_000,
    refresh_token_expires_at: now + 1_000_000_000,
    realm_id: realmId
  };
  await new TokenRepository(env).upsertConnection(realmId, realmId, null, bundle);
  return realmId;
}

function token(secret: string, permissions: string[], sub = 'admin@example.com') {
  return signTestAssertion(secret, { sub, org: 'micasa', role: 'admin', permissions });
}

// Mirrors src/routes/internal.ts's /invoices/prepare — inserts an
// invoice_preparation row with the same verification_hash algorithm
// (payloadHashFor's sha256(JSON.stringify(...))) so tests that only care
// about /invoices/create's own behavior don't need to round-trip through
// a full /invoices/prepare call to get a valid preparationId.
async function preparedBatch(env: ReturnType<typeof createTestEnv>, connectionId: string, billingPeriod: string, proposed: unknown[]): Promise<string> {
  const preparationId = crypto.randomUUID();
  const now = Date.now();
  const verificationHash = await sha256Hex(JSON.stringify({ connectionId, billingPeriod, proposed }));
  await env.DB.prepare(
    `INSERT INTO invoice_preparation (preparation_id, connection_id, billing_period, created_by, created_at, expires_at, verification_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(preparationId, connectionId, billingPeriod, 'admin@example.com', now, now + 600_000, verificationHash)
    .run();
  return preparationId;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /internal/customers/:id/billing-profile', () => {
  it('is forbidden without finance.billingProfile.view', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['some.other.permission']);
    const res = await app.fetch(req('/customers/c-1/billing-profile', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('returns null when no profile has been configured for this customer', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']);
    const res = await app.fetch(req('/customers/c-1/billing-profile', { headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: unknown };
    expect(body.profile).toBeNull();
  });
});

describe('PUT /internal/customers/:id/billing-profile', () => {
  it('is forbidden without finance.billingProfile.manage', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['some.other.permission']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 450000 })
      }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('rejects an unknown billing method', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'weekly_rate' })
      }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('rejects flat_monthly with no monthlyRateCents', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly' })
      }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('rejects a zero or negative monthlyRateCents', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const zero = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 0 })
      }),
      env
    );
    expect(zero.status).toBe(400);

    const t2 = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const negative = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: -100 })
      }),
      env
    );
    expect(negative.status).toBe(400);
  });

  it('rejects daily_rate with no dailyRateCents', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'daily_rate', moveInDate: '2026-08-01' })
      }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('rejects a malformed moveInDate', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'daily_rate', dailyRateCents: 20000, moveInDate: '08/01/2026' })
      }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('accepts manual billing with no rate fields at all', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/customers/c-1/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'manual' })
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: { billingMethod: string } };
    expect(body.profile.billingMethod).toBe('manual');
  });

  it('creates a daily_rate profile, returns it, and records an audit event with before/after values but no clinical data', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage'], 'admin@example.com');
    const res = await app.fetch(
      req('/customers/c-42/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10', moveOutDate: null })
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: { billingMethod: string; dailyRateCents: number; moveInDate: string } };
    expect(body.profile).toMatchObject({ billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10' });

    const log = await listAuditLog(env, 10);
    const entry = log.find(e => e.action === 'finance_billing_profile_updated');
    expect(entry).toBeDefined();
    expect(entry!.target).toBe('c-42');
    expect(entry!.metadata).toMatchObject({
      callerEmail: 'admin@example.com',
      before: null,
      after: { billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10' }
    });
    expect(JSON.stringify(entry!.metadata)).not.toMatch(/diagnos|medicat|clinical/i);
  });

  it('changing an existing profile records both before and after values', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t1 = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-42/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t1, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 400000 })
      }),
      env
    );
    const t2 = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-42/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10' })
      }),
      env
    );

    const log = await listAuditLog(env, 10);
    const updates = log.filter(e => e.action === 'finance_billing_profile_updated');
    expect(updates).toHaveLength(2);
    const secondUpdate = updates[0]!; // most recent first
    expect(secondUpdate.metadata).toMatchObject({
      before: { billingMethod: 'flat_monthly', monthlyRateCents: 400000 },
      after: { billingMethod: 'daily_rate', dailyRateCents: 19500 }
    });
  });

  it('GET reflects a profile after it has been set', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t1 = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-7/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t1, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 450000 })
      }),
      env
    );
    const t2 = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']);
    const res = await app.fetch(req('/customers/c-7/billing-profile', { headers: { 'X-Service-Assertion': t2 } }), env);
    const body = (await res.json()) as { profile: { billingMethod: string; monthlyRateCents: number } };
    expect(body.profile).toMatchObject({ billingMethod: 'flat_monthly', monthlyRateCents: 450000 });
  });
});

describe('POST /internal/invoices/prepare — mixed billing methods', () => {
  function stubMixedScenario() {
    const activeCustomers = [
      { Id: 'c-flat', DisplayName: 'Flat Monthly Resident' },
      { Id: 'c-daily-full', DisplayName: 'Daily Full Month Resident' },
      { Id: 'c-daily-partial', DisplayName: 'Daily Partial Month Resident' },
      { Id: 'c-manual', DisplayName: 'Manual Billing Resident' },
      { Id: 'c-daily-broken', DisplayName: 'Daily Missing Move-in Resident' },
      { Id: 'c-legacy', DisplayName: 'Legacy Unconfigured Resident' }
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(JSON.stringify({ QueryResponse: { Customer: activeCustomers } }), { status: 200 });
        }
        if (decoded.includes('ORDER BY TxnDate DESC')) {
          // Legacy rate history — only the unconfigured legacy customer has any.
          return new Response(
            JSON.stringify({ QueryResponse: { Invoice: [{ CustomerRef: { value: 'c-legacy' }, TotalAmt: 3800, TxnDate: '2026-07-01' }] } }),
            { status: 200 }
          );
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 }); // nobody invoiced yet this month
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
  }

  async function setProfile(env: ReturnType<typeof createTestEnv>, customerId: string, body: Record<string, unknown>) {
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req(`/customers/${customerId}/billing-profile`, {
        method: 'PUT',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }),
      env
    );
    expect(res.status).toBe(200);
  }

  it('calculates each resident according to their own billing method using one shared calculation service', async () => {
    const env = createTestEnv();
    await connectRealm(env);

    await setProfile(env, 'c-flat', { billingMethod: 'flat_monthly', monthlyRateCents: 450000 });
    await setProfile(env, 'c-daily-full', { billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: '2020-01-01' });
    await setProfile(env, 'c-daily-partial', { billingMethod: 'daily_rate', dailyRateCents: 19500, moveInDate: '2026-08-10' });
    await setProfile(env, 'c-manual', { billingMethod: 'manual' });
    await setProfile(env, 'c-daily-broken', { billingMethod: 'daily_rate', dailyRateCents: 20000 }); // no moveInDate
    // c-legacy: intentionally left with no billing profile at all.

    stubMixedScenario();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']);
    const res = await app.fetch(req('/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      proposed: {
        customerId: string;
        customerName: string;
        amount: number;
        billingMethod: string;
        qty: number | null;
        unitPrice: number | null;
        description: string | null;
        warning?: string;
      }[];
      skipped: { customerName: string; reason: string }[];
    };

    const byId = (id: string) => body.proposed.find(p => p.customerId === id);

    // Flat monthly — unchanged shape, no qty/unitPrice/description breakdown.
    const flat = byId('c-flat')!;
    expect(flat).toMatchObject({ amount: 4500, billingMethod: 'flat_monthly', qty: null, unitPrice: null });

    // Daily rate, full August (31 days) — Qty x UnitPrice = Amount exactly.
    const dailyFull = byId('c-daily-full')!;
    expect(dailyFull.billingMethod).toBe('daily_rate');
    expect(dailyFull.qty).toBe(31);
    expect(dailyFull.unitPrice).toBe(220);
    expect(dailyFull.amount).toBe(31 * 220);
    expect(dailyFull.description).toContain('31 days');

    // Daily rate, partial month (moved in Aug 10 → 22 billable days).
    const dailyPartial = byId('c-daily-partial')!;
    expect(dailyPartial.qty).toBe(22);
    expect(dailyPartial.unitPrice).toBe(195);
    expect(dailyPartial.amount).toBe(22 * 195);

    // Legacy unconfigured resident — old last-invoice-amount fallback,
    // with a visible warning (existing behavior + new visibility).
    const legacy = byId('c-legacy')!;
    expect(legacy).toMatchObject({ amount: 3800, billingMethod: 'legacy_flat' });
    expect(legacy.warning).toMatch(/no billing profile/i);

    // Manual billing — excluded, not proposed, surfaced as needing review.
    expect(byId('c-manual')).toBeUndefined();
    const manualSkip = body.skipped.find(s => s.customerName === 'Manual Billing Resident');
    expect(manualSkip?.reason).toMatch(/manual billing/i);

    // Daily-rate resident missing a move-in date — never guessed, flagged.
    expect(byId('c-daily-broken')).toBeUndefined();
    const brokenSkip = body.skipped.find(s => s.customerName === 'Daily Missing Move-in Resident');
    expect(brokenSkip?.reason).toMatch(/needs billing review/i);
    expect(brokenSkip?.reason).toMatch(/move-in date/i);
  });

  it('is idempotent: a daily-rate resident already invoiced this month is skipped regardless of billing method', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    await setProfile(env, 'c-daily-full', { billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: '2020-01-01' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(JSON.stringify({ QueryResponse: { Customer: [{ Id: 'c-daily-full', DisplayName: 'Daily Full Month Resident' }] } }), { status: 200 });
        }
        if (decoded.includes('ORDER BY TxnDate DESC')) {
          return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(JSON.stringify({ QueryResponse: { Invoice: [{ CustomerRef: { value: 'c-daily-full' } }] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']);
    const res = await app.fetch(req('/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' } }), env);
    const body = (await res.json()) as { proposed: unknown[]; skipped: { reason: string }[] };
    expect(body.proposed).toHaveLength(0);
    expect(body.skipped[0]?.reason).toBe('Already invoiced this month');
  });
});

describe('POST /internal/invoices/create — daily_rate QBO payload', () => {
  it('sends Qty = billable days and UnitPrice = daily rate, with Amount exactly equal to their product, plus a Description breakdown', async () => {
    const env = createTestEnv();
    const connectionId = await connectRealm(env);
    const preview = [
      {
        customerId: 'c-daily-full',
        customerName: 'Daily Full Month Resident',
        amount: 31 * 220,
        invoiceDate: '2026-08-20',
        dueDate: '2026-09-01',
        billingMethod: 'daily_rate',
        qty: 31,
        unitPrice: 220,
        description: 'Residential Care\nAug 1–Aug 31, 2026\n31 days × $220.00/day'
      }
    ];
    const preparationId = await preparedBatch(env, connectionId, '2026-08', preview);
    const created: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Invoice')) return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
        if (decoded.includes('FROM Item')) {
          return new Response(JSON.stringify({ QueryResponse: { Item: [{ Id: 'item-1', Name: 'Room and Board' }] } }), { status: 200 });
        }
        if (url.includes('/invoice?')) {
          created.push(JSON.parse((init?.body as string) ?? '{}'));
          return new Response(JSON.stringify({ Invoice: { Id: 'inv-created-1' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']);
    const res = await app.fetch(
      req('/invoices/create', {
        method: 'POST',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm: true,
          idempotencyKey: 'daily-rate-create-1',
          preparationId,
          preview
        })
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { status: string }[]; created: number };
    expect(body.results).toEqual([{ name: 'Daily Full Month Resident', status: 'created', invoiceId: 'inv-created-1', amount: 31 * 220 }]);
    expect(body.created).toBe(1);

    expect(created).toHaveLength(1);
    const line = (created[0]!.Line as Record<string, unknown>[])[0]!;
    const detail = line.SalesItemLineDetail as Record<string, unknown>;
    expect(detail.Qty).toBe(31);
    expect(detail.UnitPrice).toBe(220);
    expect(line.Amount).toBe(31 * 220);
    expect(line.Amount).toBe((detail.Qty as number) * (detail.UnitPrice as number));
    expect(line.Description).toContain('31 days');
  });

  it('rejects a tampered/inconsistent daily-rate row rather than creating a mismatched invoice', async () => {
    const env = createTestEnv();
    const connectionId = await connectRealm(env);
    const preview = [
      {
        customerId: 'c-daily-full',
        customerName: 'Daily Full Month Resident',
        amount: 999999, // does not equal qty * unitPrice
        invoiceDate: '2026-08-20',
        dueDate: '2026-09-01',
        billingMethod: 'daily_rate',
        qty: 31,
        unitPrice: 220
      }
    ];
    const preparationId = await preparedBatch(env, connectionId, '2026-08', preview);
    const created: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Invoice')) return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
        if (decoded.includes('FROM Item')) return new Response(JSON.stringify({ QueryResponse: { Item: [] } }), { status: 200 });
        if (url.includes('/invoice?')) {
          created.push(JSON.parse((init?.body as string) ?? '{}'));
          return new Response(JSON.stringify({ Invoice: { Id: 'should-not-be-created' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']);
    const res = await app.fetch(
      req('/invoices/create', {
        method: 'POST',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm: true,
          idempotencyKey: 'daily-rate-tampered-1',
          preparationId,
          preview
        })
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { status: string; reason?: string }[]; created: number };
    expect(body.results).toEqual([{ name: 'Daily Full Month Resident', status: 'skipped', reason: 'Invalid daily-rate calculation (amount does not equal qty × unitPrice)' }]);
    expect(body.created).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('leaves flat_monthly/legacy invoice creation completely unchanged (Qty:1, UnitPrice = amount, no Description)', async () => {
    const env = createTestEnv();
    const connectionId = await connectRealm(env);
    const preview = [{ customerId: 'c-flat', customerName: 'Flat Monthly Resident', amount: 4500, invoiceDate: '2026-08-20', dueDate: '2026-09-01' }];
    const preparationId = await preparedBatch(env, connectionId, '2026-08', preview);
    const created: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Invoice')) return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
        if (decoded.includes('FROM Item')) return new Response(JSON.stringify({ QueryResponse: { Item: [] } }), { status: 200 });
        if (url.includes('/invoice?')) {
          created.push(JSON.parse((init?.body as string) ?? '{}'));
          return new Response(JSON.stringify({ Invoice: { Id: 'inv-flat-1' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']);
    await app.fetch(
      req('/invoices/create', {
        method: 'POST',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm: true,
          idempotencyKey: 'flat-create-1',
          preparationId,
          preview
        })
      }),
      env
    );
    const line = (created[0]!.Line as Record<string, unknown>[])[0]!;
    const detail = line.SalesItemLineDetail as Record<string, unknown>;
    expect(detail.Qty).toBe(1);
    expect(detail.UnitPrice).toBe(4500);
    expect(line.Amount).toBe(4500);
    expect(line.Description).toBeUndefined();
  });
});
