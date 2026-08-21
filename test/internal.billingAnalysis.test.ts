// Coverage for the billing-analysis routes added on top of the
// billing-profile feature: POST /internal/billing-analysis/run (read-only
// suggestion generation from historical invoices) and
// POST /internal/billing-analysis/bulk-apply (writes only fresh,
// server-recomputed High-confidence suggestions for customers with no
// existing profile). Same helpers/patterns as
// test/internal.billingProfiles.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { TokenRepository, type TokenBundle } from '../src/lib/tokenRepository';
import { listAuditLog } from '../src/lib/auditLog';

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

afterEach(() => {
  vi.unstubAllGlobals();
});

function qboCareLine(qty: number, unitPriceDollars: number, overrides: Record<string, unknown> = {}) {
  return {
    Amount: qty * unitPriceDollars,
    DetailType: 'SalesItemLineDetail',
    SalesItemLineDetail: { ItemRef: { value: 'item-care', name: 'Residential Care' }, Qty: qty, UnitPrice: unitPriceDollars },
    ...overrides
  };
}

function qboInvoice(id: string, customerId: string, txnDate: string, lines: unknown[]) {
  return { Id: id, TxnDate: txnDate, CustomerRef: { value: customerId }, Line: lines };
}

describe('POST /internal/billing-analysis/run', () => {
  it('is forbidden without finance.billingProfile.manage', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['some.other.permission']);
    const res = await app.fetch(req('/billing-analysis/run', { method: 'POST', headers: { 'X-Service-Assertion': t } }), env);
    expect(res.status).toBe(403);
  });

  it('classifies a mix of flat-monthly, daily-rate, and review-needed customers from real invoice history', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Customer: [
                  { Id: 'c-flat', DisplayName: 'Flat Resident' },
                  { Id: 'c-daily', DisplayName: 'Daily Resident' },
                  { Id: 'c-new', DisplayName: 'Brand New Resident' }
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Invoice: [
                  qboInvoice('inv-1', 'c-flat', '2026-02-20', [qboCareLine(1, 6000)]),
                  qboInvoice('inv-2', 'c-flat', '2026-03-20', [qboCareLine(1, 6000)]),
                  qboInvoice('inv-3', 'c-flat', '2026-04-20', [qboCareLine(1, 6000)]),
                  qboInvoice('inv-4', 'c-daily', '2026-02-20', [qboCareLine(28, 220)]),
                  qboInvoice('inv-5', 'c-daily', '2026-03-20', [qboCareLine(31, 220)]),
                  qboInvoice('inv-6', 'c-daily', '2026-04-20', [qboCareLine(30, 220)])
                  // c-new has zero invoices — insufficient history
                ]
              }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(req('/billing-analysis/run', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: { customerId: string; suggestedMethod: string; confidence: string; suggestedMonthlyRateCents: number | null; suggestedDailyRateCents: number | null }[];
      summary: { totalCustomers: number; flatMonthly: number; dailyRate: number; reviewNeeded: number; alreadyConfigured: number };
    };

    expect(body.summary).toEqual({ totalCustomers: 3, flatMonthly: 1, dailyRate: 1, reviewNeeded: 1, alreadyConfigured: 0 });

    const flat = body.results.find((r) => r.customerId === 'c-flat')!;
    expect(flat.suggestedMethod).toBe('flat_monthly');
    expect(flat.confidence).toBe('high');
    expect(flat.suggestedMonthlyRateCents).toBe(600000);

    const daily = body.results.find((r) => r.customerId === 'c-daily')!;
    expect(daily.suggestedMethod).toBe('daily_rate');
    expect(daily.confidence).toBe('high');
    expect(daily.suggestedDailyRateCents).toBe(22000);

    const brandNew = body.results.find((r) => r.customerId === 'c-new')!;
    expect(brandNew.suggestedMethod).toBe('review_needed');
  });

  it('flags a conflict when historical evidence disagrees with an existing Admin-configured profile, without changing it', async () => {
    const env = createTestEnv();
    await connectRealm(env);

    // Admin configured this resident as flat $5,000/mo, but their real
    // invoice history looks like a clean $220/day pattern.
    const setupToken = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-conflict/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': setupToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 500000 })
      }),
      env
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(JSON.stringify({ QueryResponse: { Customer: [{ Id: 'c-conflict', DisplayName: 'Conflict Resident' }] } }), { status: 200 });
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Invoice: [
                  qboInvoice('inv-1', 'c-conflict', '2026-02-20', [qboCareLine(28, 220)]),
                  qboInvoice('inv-2', 'c-conflict', '2026-03-20', [qboCareLine(31, 220)]),
                  qboInvoice('inv-3', 'c-conflict', '2026-04-20', [qboCareLine(30, 220)])
                ]
              }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(req('/billing-analysis/run', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' } }), env);
    const body = (await res.json()) as { results: { customerId: string; hasExistingProfile: boolean; conflictsWithExisting: boolean; existingProfile: { billingMethod: string } | null }[] };
    const row = body.results.find((r) => r.customerId === 'c-conflict')!;
    expect(row.hasExistingProfile).toBe(true);
    expect(row.existingProfile?.billingMethod).toBe('flat_monthly');
    expect(row.conflictsWithExisting).toBe(true);

    // Never auto-changed.
    const getRes = await app.fetch(req('/customers/c-conflict/billing-profile', { headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']) } }), env);
    const getBody = (await getRes.json()) as { profile: { billingMethod: string; monthlyRateCents: number } };
    expect(getBody.profile).toMatchObject({ billingMethod: 'flat_monthly', monthlyRateCents: 500000 });
  });

  it('does not flag a conflict when an existing profile matches the historical pattern', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const setupToken = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-match/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': setupToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: '2020-01-01' })
      }),
      env
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(JSON.stringify({ QueryResponse: { Customer: [{ Id: 'c-match', DisplayName: 'Matching Resident' }] } }), { status: 200 });
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Invoice: [
                  qboInvoice('inv-1', 'c-match', '2026-02-20', [qboCareLine(28, 220)]),
                  qboInvoice('inv-2', 'c-match', '2026-03-20', [qboCareLine(31, 220)]),
                  qboInvoice('inv-3', 'c-match', '2026-04-20', [qboCareLine(30, 220)])
                ]
              }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(req('/billing-analysis/run', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' } }), env);
    const body = (await res.json()) as { results: { customerId: string; conflictsWithExisting: boolean }[] };
    expect(body.results.find((r) => r.customerId === 'c-match')!.conflictsWithExisting).toBe(false);
  });
});

describe('POST /internal/billing-analysis/bulk-apply', () => {
  it('is forbidden without finance.billingProfile.manage', async () => {
    const env = createTestEnv();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['some.other.permission']);
    const res = await app.fetch(
      req('/billing-analysis/bulk-apply', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ customerIds: ['c-1'] }) }),
      env
    );
    expect(res.status).toBe(403);
  });

  it('rejects an empty or missing customerIds array', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/billing-analysis/bulk-apply', { method: 'POST', headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' }, body: JSON.stringify({ customerIds: [] }) }),
      env
    );
    expect(res.status).toBe(400);
  });

  function stubBulkApplyScenario() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const decoded = decodeURIComponent(url);
        if (decoded.includes('FROM Customer')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Customer: [
                  { Id: 'c-daily-high', DisplayName: 'High Confidence Daily Resident' },
                  { Id: 'c-daily-medium', DisplayName: 'Medium Confidence Daily Resident' },
                  { Id: 'c-already', DisplayName: 'Already Configured Resident' }
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (decoded.includes('FROM Invoice')) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Invoice: [
                  qboInvoice('inv-1', 'c-daily-high', '2026-02-20', [qboCareLine(28, 220)]),
                  qboInvoice('inv-2', 'c-daily-high', '2026-03-20', [qboCareLine(31, 220)]),
                  qboInvoice('inv-3', 'c-daily-high', '2026-04-20', [qboCareLine(30, 220)]),
                  qboInvoice('inv-4', 'c-daily-medium', '2026-06-20', [qboCareLine(30, 195)]),
                  qboInvoice('inv-5', 'c-daily-medium', '2026-07-20', [qboCareLine(31, 195)]),
                  qboInvoice('inv-6', 'c-already', '2026-02-20', [qboCareLine(28, 220)]),
                  qboInvoice('inv-7', 'c-already', '2026-03-20', [qboCareLine(31, 220)]),
                  qboInvoice('inv-8', 'c-already', '2026-04-20', [qboCareLine(30, 220)])
                ]
              }
            }),
            { status: 200 }
          );
        }
        if (url.includes('/invoice?')) {
          throw new Error('bulk-apply must never create an invoice');
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
  }

  it('applies only the High-confidence suggestion, skips Medium confidence, and never overwrites an already-configured customer', async () => {
    const env = createTestEnv();
    await connectRealm(env);

    const setupToken = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    await app.fetch(
      req('/customers/c-already/billing-profile', {
        method: 'PUT',
        headers: { 'X-Service-Assertion': setupToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents: 999900 })
      }),
      env
    );

    stubBulkApplyScenario();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage'], 'admin@example.com');
    const res = await app.fetch(
      req('/billing-analysis/bulk-apply', {
        method: 'POST',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerIds: ['c-daily-high', 'c-daily-medium', 'c-already'] })
      }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      applied: { customerId: string; billingMethod: string; dailyRateCents: number | null; billingEffectiveDate: string | null }[];
      skipped: { customerId: string; reason: string }[];
    };

    expect(body.applied).toHaveLength(1);
    expect(body.applied[0]).toMatchObject({ customerId: 'c-daily-high', billingMethod: 'daily_rate', dailyRateCents: 22000 });
    expect(body.applied[0]!.billingEffectiveDate).toBe('2026-02-01');

    const medium = body.skipped.find((s) => s.customerId === 'c-daily-medium');
    expect(medium?.reason).toMatch(/not high confidence/i);

    const already = body.skipped.find((s) => s.customerId === 'c-already');
    expect(already?.reason).toMatch(/already has a configured billing profile/i);

    // The applied profile actually persisted, with no fabricated move-in date.
    const getRes = await app.fetch(
      req('/customers/c-daily-high/billing-profile', { headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']) } }),
      env
    );
    const getBody = (await getRes.json()) as { profile: { billingMethod: string; dailyRateCents: number; moveInDate: string | null; billingEffectiveDate: string | null } };
    expect(getBody.profile).toMatchObject({ billingMethod: 'daily_rate', dailyRateCents: 22000, moveInDate: null, billingEffectiveDate: '2026-02-01' });

    // The already-configured resident's profile is untouched.
    const getAlreadyRes = await app.fetch(
      req('/customers/c-already/billing-profile', { headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']) } }),
      env
    );
    const getAlreadyBody = (await getAlreadyRes.json()) as { profile: { billingMethod: string; monthlyRateCents: number } };
    expect(getAlreadyBody.profile).toMatchObject({ billingMethod: 'flat_monthly', monthlyRateCents: 999900 });

    // Audit trail: one finance_billing_profile_updated for the applied
    // profile (sourced from bulk_analysis, before:null), plus one summary
    // finance_billing_profile_bulk_applied event.
    const log = await listAuditLog(env, 20);
    const updated = log.find((e) => e.action === 'finance_billing_profile_updated' && e.target === 'c-daily-high');
    expect(updated).toBeDefined();
    expect(updated!.metadata).toMatchObject({ source: 'bulk_analysis', before: null, after: { billingMethod: 'daily_rate', dailyRateCents: 22000 } });

    const summaryEvent = log.find((e) => e.action === 'finance_billing_profile_bulk_applied');
    expect(summaryEvent).toBeDefined();
    expect(summaryEvent!.metadata).toMatchObject({ requested: 3, applied: 1, skipped: 2 });
  });

  it('never calls the QuickBooks invoice-creation endpoint', async () => {
    const env = createTestEnv();
    await connectRealm(env);
    stubBulkApplyScenario();
    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
    const res = await app.fetch(
      req('/billing-analysis/bulk-apply', {
        method: 'POST',
        headers: { 'X-Service-Assertion': t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerIds: ['c-daily-high'] })
      }),
      env
    );
    expect(res.status).toBe(200);
  });
});
