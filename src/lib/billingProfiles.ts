import type { Env } from '../env';
import type { BillingMethod, BillingProfile } from './billingCalculator';

// Thin D1 access layer over the billing_profiles table (migrations/0007).
// Every read/write is keyed by qbo_customer_id — the QuickBooks customer
// id is the only identity this table ever needs, since QBO is the system
// of record for the customer itself. Calculation logic never lives here;
// see billingCalculator.ts.

export interface StoredBillingProfile extends BillingProfile {
  qboCustomerId: string;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

interface BillingProfileRow {
  qbo_customer_id: string;
  billing_method: string;
  monthly_rate_cents: number | null;
  daily_rate_cents: number | null;
  move_in_date: string | null;
  move_out_date: string | null;
  billing_effective_date: string | null;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
}

function toStoredProfile(row: BillingProfileRow): StoredBillingProfile {
  return {
    qboCustomerId: row.qbo_customer_id,
    billingMethod: row.billing_method as BillingMethod,
    monthlyRateCents: row.monthly_rate_cents,
    dailyRateCents: row.daily_rate_cents,
    moveInDate: row.move_in_date,
    moveOutDate: row.move_out_date,
    billingEffectiveDate: row.billing_effective_date,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function getBillingProfile(env: Env, qboCustomerId: string): Promise<StoredBillingProfile | null> {
  const row = await env.DB.prepare(`SELECT * FROM billing_profiles WHERE qbo_customer_id = ?`)
    .bind(qboCustomerId)
    .first<BillingProfileRow>();
  return row ? toStoredProfile(row) : null;
}

// Used by /invoices/prepare and /invoices/create to look up every
// configured profile in one query rather than one round trip per
// customer.
export async function getAllBillingProfiles(env: Env): Promise<Map<string, StoredBillingProfile>> {
  const { results } = await env.DB.prepare(`SELECT * FROM billing_profiles`).all<BillingProfileRow>();
  const map = new Map<string, StoredBillingProfile>();
  for (const row of results ?? []) {
    map.set(row.qbo_customer_id, toStoredProfile(row));
  }
  return map;
}

export interface BillingProfileInput {
  billingMethod: BillingMethod;
  monthlyRateCents: number | null;
  dailyRateCents: number | null;
  moveInDate: string | null;
  moveOutDate: string | null;
  billingEffectiveDate: string | null;
}

// Upserts a customer's billing profile. Callers are responsible for
// validation (see financeSchemas-equivalent validation in routes/internal.ts)
// and for recording the audit event — this function only ever writes the
// row, so audit metadata can be built from the before/after values the
// caller already has in hand.
export async function upsertBillingProfile(
  env: Env,
  qboCustomerId: string,
  input: BillingProfileInput,
  updatedBy: string | null
): Promise<StoredBillingProfile> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO billing_profiles
       (qbo_customer_id, billing_method, monthly_rate_cents, daily_rate_cents, move_in_date, move_out_date, billing_effective_date, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (qbo_customer_id) DO UPDATE SET
       billing_method = excluded.billing_method,
       monthly_rate_cents = excluded.monthly_rate_cents,
       daily_rate_cents = excluded.daily_rate_cents,
       move_in_date = excluded.move_in_date,
       move_out_date = excluded.move_out_date,
       billing_effective_date = excluded.billing_effective_date,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`
  )
    .bind(
      qboCustomerId,
      input.billingMethod,
      input.monthlyRateCents,
      input.dailyRateCents,
      input.moveInDate,
      input.moveOutDate,
      input.billingEffectiveDate,
      updatedBy,
      now,
      now
    )
    .run();

  const saved = await getBillingProfile(env, qboCustomerId);
  if (!saved) throw new Error('Billing profile upsert did not persist');
  return saved;
}
