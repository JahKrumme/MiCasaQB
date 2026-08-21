// Multi-company QuickBooks — Stage 3 (Finance defense-in-depth). The
// canonical cross-company regression fixture: two connected companies
// ("Towanda" and "Tyler") each with their own QuickBooks customer id "100"
// — colliding ids are the norm, not an edge case, since QuickBooks assigns
// customer/invoice ids sequentially PER COMPANY, not globally (see
// docs/CUSTOMER_MAPPING.md). Every test here asserts that Finance data and
// business logic (billing profiles, invoice preparation/confirmation,
// payment confirmation/recording, and the scheduled cron jobs) stay
// correctly scoped by connection_id even under this worst-case identical-id
// collision — not just that HTTP routing carries a connectionId around.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createTestEnv } from './helpers/testEnv';
import { signTestAssertion } from './helpers/signAssertion';
import { TokenRepository, type TokenBundle } from '../src/lib/tokenRepository';

const BASE = 'https://test.example.com';

function req(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, init);
}

function token(secret: string, permissions: string[], sub = 'admin@example.com') {
  return signTestAssertion(secret, { sub, org: 'micasa', role: 'admin', permissions });
}

function bundle(realmId: string): TokenBundle {
  const now = Date.now();
  return {
    access_token: `access-${realmId}`,
    refresh_token: `refresh-${realmId}`,
    token_type: 'bearer',
    access_token_expires_at: now + 3600_000,
    refresh_token_expires_at: now + 100 * 24 * 60 * 60 * 1000,
    realm_id: realmId
  };
}

async function connectTwoCompanies(env: ReturnType<typeof createTestEnv>) {
  const repo = new TokenRepository(env);
  await repo.upsertConnection('conn-towanda', 'realm-towanda', 'entity-towanda', bundle('realm-towanda'));
  await repo.upsertConnection('conn-tyler', 'realm-tyler', 'entity-tyler', bundle('realm-tyler'));
}

async function setBillingProfile(env: ReturnType<typeof createTestEnv>, connectionId: string, customerId: string, monthlyRateCents: number) {
  const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.manage']);
  const res = await app.fetch(
    req(`/internal/customers/${customerId}/billing-profile`, {
      method: 'PUT',
      headers: { 'X-Service-Assertion': t, 'X-Connection-Id': connectionId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ billingMethod: 'flat_monthly', monthlyRateCents })
    }),
    env
  );
  expect(res.status).toBe(200);
}

// Both companies' realmId appears in every qbQuery/qbCreate URL
// (/v3/company/<realmId>/...), so a single fetch mock can serve
// company-specific fixtures by inspecting the URL — exactly like the real
// QuickBooks API scopes every request by the realm the access token was
// issued for.
function stubBothCompanies(opts: { towandaCustomerName?: string; tylerCustomerName?: string } = {}) {
  const towandaName = opts.towandaCustomerName ?? 'Jane Smith';
  const tylerName = opts.tylerCustomerName ?? 'Jane Smith';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const decoded = decodeURIComponent(url);
      const isTowanda = decoded.includes('/company/realm-towanda/');
      if (decoded.includes('FROM Customer')) {
        const name = isTowanda ? towandaName : tylerName;
        return new Response(JSON.stringify({ QueryResponse: { Customer: [{ Id: '100', DisplayName: name }] } }), { status: 200 });
      }
      if (decoded.includes('FROM Item')) {
        return new Response(JSON.stringify({ QueryResponse: { Item: [{ Id: 'item-1', Name: 'Room and Board' }] } }), { status: 200 });
      }
      // Both "already invoiced this month" and "legacy rate history"
      // queries hit FROM Invoice — nobody's invoiced yet and nobody has
      // rate history in this fixture (everyone has an explicit profile).
      if (decoded.includes('FROM Invoice')) {
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      }
      if (url.includes('/invoice?') || url.includes('/payment?')) {
        return new Response(JSON.stringify({ Invoice: { Id: `inv-${isTowanda ? 'towanda' : 'tyler'}-1` }, Payment: { Id: `pmt-${isTowanda ? 'towanda' : 'tyler'}-1` } }), { status: 200 });
      }
      return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Canonical fixture — identical customer id 100 "Jane Smith" in two companies, same $5,000 rate', () => {
  it('each company prepares its own $5,000 invoice for its own customer 100, completely isolated from the other', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    await setBillingProfile(env, 'conn-towanda', '100', 500000);
    await setBillingProfile(env, 'conn-tyler', '100', 500000);
    stubBothCompanies();

    const towandaRes = await app.fetch(
      req('/internal/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-towanda' } }),
      env
    );
    const tylerRes = await app.fetch(
      req('/internal/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-tyler' } }),
      env
    );
    expect(towandaRes.status).toBe(200);
    expect(tylerRes.status).toBe(200);
    const towandaBody = (await towandaRes.json()) as { preparationId: string; proposed: { customerId: string; customerName: string; amount: number }[] };
    const tylerBody = (await tylerRes.json()) as { preparationId: string; proposed: { customerId: string; customerName: string; amount: number }[] };

    expect(towandaBody.proposed).toMatchObject([{ customerId: '100', customerName: 'Jane Smith', amount: 5000, billingMethod: 'flat_monthly', qty: null, unitPrice: null }]);
    expect(tylerBody.proposed).toEqual(towandaBody.proposed.map(p => ({ ...p })));
    // Distinct preparation batches even though every visible field matches —
    // proves isolation isn't merely "the numbers happen to differ."
    expect(towandaBody.preparationId).not.toBe(tylerBody.preparationId);
  });

  it('deleting/changing one company\'s customer-100 profile never touches the other company\'s', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    await setBillingProfile(env, 'conn-towanda', '100', 500000);
    await setBillingProfile(env, 'conn-tyler', '100', 500000);

    // Change Towanda's rate — Tyler's must stay exactly $5,000.
    await setBillingProfile(env, 'conn-towanda', '100', 750000);

    const t = await token(env.FINANCE_INTERNAL_SECRET!, ['finance.billingProfile.view']);
    const tylerRes = await app.fetch(
      req('/internal/customers/100/billing-profile', { headers: { 'X-Service-Assertion': t, 'X-Connection-Id': 'conn-tyler' } }),
      env
    );
    const tylerBody = (await tylerRes.json()) as { profile: { monthlyRateCents: number } };
    expect(tylerBody.profile.monthlyRateCents).toBe(500000);
  });
});

describe('Regression insurance — different rates for the same colliding customer id prove no cross-company bleed', () => {
  it('/invoices/prepare returns the correct rate per connection, never the other company\'s', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    await setBillingProfile(env, 'conn-towanda', '100', 500000); // $5,000
    await setBillingProfile(env, 'conn-tyler', '100', 300000); // $3,000
    stubBothCompanies({ towandaCustomerName: 'Towanda Resident', tylerCustomerName: 'Tyler Resident' });

    const towandaRes = await app.fetch(
      req('/internal/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-towanda' } }),
      env
    );
    const tylerRes = await app.fetch(
      req('/internal/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-tyler' } }),
      env
    );
    const towandaBody = (await towandaRes.json()) as { proposed: { amount: number }[] };
    const tylerBody = (await tylerRes.json()) as { proposed: { amount: number }[] };
    expect(towandaBody.proposed[0]?.amount).toBe(5000);
    expect(tylerBody.proposed[0]?.amount).toBe(3000);
  });
});

describe('Cross-connection tampering — invoice preparation cannot be confirmed under a different company', () => {
  it('/invoices/create rejects a preparationId minted for a different connection, and never creates the invoice', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    await setBillingProfile(env, 'conn-towanda', '100', 500000);
    await setBillingProfile(env, 'conn-tyler', '100', 500000);
    stubBothCompanies();

    const prepareRes = await app.fetch(
      req('/internal/invoices/prepare', { method: 'POST', headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-towanda' } }),
      env
    );
    const { preparationId, proposed } = (await prepareRes.json()) as { preparationId: string; proposed: unknown[] };

    // Attempt to confirm Towanda's prepared batch against Tyler — Tyler
    // also has a customer 100, so without Stage 3's binding this would
    // silently create a real invoice in the wrong company.
    const tamperedRes = await app.fetch(
      req('/internal/invoices/create', {
        method: 'POST',
        headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-tyler', 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true, idempotencyKey: 'tamper-1', preparationId, preview: proposed })
      }),
      env
    );
    expect(tamperedRes.status).toBe(400);
    const tamperedBody = (await tamperedRes.json()) as { error: string };
    expect(tamperedBody.error).toMatch(/different QuickBooks company/i);

    // The batch is still valid and usable under the CORRECT connection —
    // a rejected cross-company attempt must not burn the preparation.
    const correctRes = await app.fetch(
      req('/internal/invoices/create', {
        method: 'POST',
        headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.invoices.manage']), 'X-Connection-Id': 'conn-towanda', 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true, idempotencyKey: 'correct-1', preparationId, preview: proposed })
      }),
      env
    );
    expect(correctRes.status).toBe(200);
    const correctBody = (await correctRes.json()) as { created: number };
    expect(correctBody.created).toBe(1);
  });
});

describe('Cross-connection tampering — a payment confirmation token cannot be replayed under a different company', () => {
  it('/payments/record rejects a token confirmed under a different connection, and the token remains usable under the correct one', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    stubBothCompanies();

    const confirmRes = await app.fetch(
      req('/internal/payments/confirm', {
        method: 'POST',
        headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.payments.manage']), 'X-Connection-Id': 'conn-towanda', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId: '100', invoiceId: 'inv-1', paymentAmount: 500, paymentDate: '2026-08-20' })
      }),
      env
    );
    expect(confirmRes.status).toBe(200);
    const { token: paymentToken, customerId, invoiceId, paymentAmount, paymentDate } = (await confirmRes.json()) as {
      token: string; customerId: string; invoiceId: string; paymentAmount: number; paymentDate: string;
    };

    // Tyler also has a customer/invoice with matching ids in a realistic
    // deployment — replaying the token under Tyler must be refused.
    const tamperedRes = await app.fetch(
      req('/internal/payments/record', {
        method: 'POST',
        headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.payments.manage']), 'X-Connection-Id': 'conn-tyler', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: paymentToken, customerId, invoiceId, paymentAmount, paymentDate })
      }),
      env
    );
    expect(tamperedRes.status).toBe(400);
    const tamperedBody = (await tamperedRes.json()) as { error: string };
    expect(tamperedBody.error).toMatch(/different QuickBooks company/i);

    // Still valid under the connection it was actually confirmed for.
    const correctRes = await app.fetch(
      req('/internal/payments/record', {
        method: 'POST',
        headers: { 'X-Service-Assertion': await token(env.FINANCE_INTERNAL_SECRET!, ['finance.payments.manage']), 'X-Connection-Id': 'conn-towanda', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: paymentToken, customerId, invoiceId, paymentAmount, paymentDate })
      }),
      env
    );
    expect(correctRes.status).toBe(200);
    const correctBody = (await correctRes.json()) as { success: boolean };
    expect(correctBody.success).toBe(true);
  });
});

describe('Scheduled jobs (Strategy A) — one company failing never blocks the other from running', () => {
  it('runs overdue-check for both connected companies independently, one entry per connection', async () => {
    const env = createTestEnv();
    await connectTwoCompanies(env);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/company/realm-towanda/')) {
          return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 }); // no overdue invoices, never touches Gmail
        }
        if (url.includes('/company/realm-tyler/')) {
          return new Response(JSON.stringify({ QueryResponse: { Invoice: [{ DocNumber: '1', CustomerRef: { name: 'Tyler Resident' }, DueDate: '2026-07-01', Balance: '100.00' }] } }), { status: 200 });
        }
        if (url === 'https://oauth2.googleapis.com/token') {
          // Tyler's Gmail send fails — must not affect Towanda's (already-succeeded) result.
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        return new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 });
      })
    );
    const res = await app.fetch(new Request(`${BASE}/api/cron/overdue-check`, { method: 'POST', headers: { 'X-Cron-Secret': env.CRON_SECRET! } }), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { perConnection: { connectionId: string; status: string; httpStatus: number }[] };
    expect(body.perConnection).toHaveLength(2);
    const towanda = body.perConnection.find(r => r.connectionId === 'conn-towanda')!;
    const tyler = body.perConnection.find(r => r.connectionId === 'conn-tyler')!;
    expect(towanda.status).toBe('ok');
    expect(tyler.status).toBe('gmail-error');
    expect(tyler.httpStatus).toBe(502);
  });
});
