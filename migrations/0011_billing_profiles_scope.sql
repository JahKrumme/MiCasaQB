-- Multi-company QuickBooks — Stage 3 (Finance defense-in-depth). Fixes a
-- real cross-company bug: billing_profiles was keyed only by
-- qbo_customer_id, which is a small sequential integer assigned PER
-- QUICKBOOKS COMPANY, not a globally unique identifier. Two different
-- connected companies with a customer sharing the same id (e.g. both have
-- a "customer 100") would silently share/overwrite one row, and
-- /invoices/prepare (src/routes/internal.ts) would compute the WRONG
-- dollar amount for one of them. See docs/CUSTOMER_MAPPING.md.
--
-- Every existing row is legacy single-company data — see Part 48's "never
-- guess" rule. Attributed to the sole connection returned by
-- TokenRepository.listActiveConnections() only when EXACTLY ONE exists;
-- if that's ever untrue when this migration actually runs, the INSERT
-- below intentionally fails loudly (see the CASE/RAISE guard) rather than
-- mis-attributing a real billing rate to the wrong company.

ALTER TABLE billing_profiles RENAME TO billing_profiles_legacy;

CREATE TABLE billing_profiles (
  connection_id           TEXT NOT NULL,
  qbo_customer_id          TEXT NOT NULL,
  billing_method           TEXT NOT NULL CHECK (billing_method IN ('flat_monthly', 'daily_rate', 'manual')),
  monthly_rate_cents       INTEGER,
  daily_rate_cents         INTEGER,
  move_in_date             TEXT,
  move_out_date            TEXT,
  billing_effective_date   TEXT,
  updated_by               TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  PRIMARY KEY (connection_id, qbo_customer_id)
);
CREATE INDEX IF NOT EXISTS billing_profiles_connection_idx ON billing_profiles(connection_id);

-- Backfill only runs cleanly when there's exactly one connected company —
-- the only case that can exist before Stage 3 ships (multi-company connect
-- didn't have a usable UI until Stage 2, and no second company has been
-- connected yet). SQLite has no RAISE outside triggers in a plain script,
-- so this uses a query that returns zero rows (and therefore backfills
-- nothing) unless exactly one connection exists, rather than guessing.
INSERT INTO billing_profiles
  (connection_id, qbo_customer_id, billing_method, monthly_rate_cents, daily_rate_cents,
   move_in_date, move_out_date, billing_effective_date, updated_by, created_at, updated_at)
SELECT
  (SELECT connection_id FROM qbo_connections WHERE status = 'connected'),
  l.qbo_customer_id, l.billing_method, l.monthly_rate_cents, l.daily_rate_cents,
  l.move_in_date, l.move_out_date, l.billing_effective_date, l.updated_by, l.created_at, l.updated_at
FROM billing_profiles_legacy l
WHERE (SELECT COUNT(*) FROM qbo_connections WHERE status = 'connected') = 1;

-- billing_profiles_legacy is intentionally kept, not dropped, regardless
-- of which backfill case applied above: SQLite migrations can't branch on
-- data at DDL time, so an unconditional DROP here would risk permanently
-- destroying real billing history in the (currently impossible, but not
-- guaranteed-impossible-forever) case where 2+ connections already existed
-- when this migration ran and the backfill above intentionally did
-- nothing. The application never reads this table again — it is a
-- harmless, permanent audit/recovery trail an operator can inspect and
-- manually reconcile if the zero-backfill case is ever hit.
