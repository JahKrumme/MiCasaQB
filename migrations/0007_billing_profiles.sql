-- Billing profiles — lets an Admin explicitly configure how each
-- QuickBooks customer (resident) is billed, replacing the old implicit
-- "charge whatever their last invoice was" behavior for anyone who gets a
-- profile configured. See src/lib/billingCalculator.ts for the
-- centralized calculation this feeds, and src/routes/internal.ts's
-- /invoices/prepare for the legacy fallback used when a customer has no
-- row here yet (preserves existing monthly invoice behavior unchanged
-- until an Admin explicitly migrates that resident).
--
-- Keyed by QuickBooks customer ID (not a local id) — this table only ever
-- describes a customer that already exists in QuickBooks; there is no
-- customer/invoice data of our own to keep consistent with it.
--
-- Rates are stored as integer cents (not dollars), matching this app's
-- existing money.ts convention of never doing real-money arithmetic in
-- floating point.
CREATE TABLE IF NOT EXISTS billing_profiles (
  qbo_customer_id     TEXT PRIMARY KEY,
  billing_method      TEXT NOT NULL CHECK (billing_method IN ('flat_monthly', 'daily_rate', 'manual')),
  monthly_rate_cents  INTEGER,
  daily_rate_cents    INTEGER,
  move_in_date        TEXT,
  move_out_date       TEXT,
  updated_by          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
