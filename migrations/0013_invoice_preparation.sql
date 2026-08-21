-- Multi-company QuickBooks — Stage 3. Binds /invoices/prepare's proposed
-- batch to the specific connection (company) it was computed for, so
-- /invoices/create can refuse to create real invoices from a batch that
-- was prepared under a different company than the one it's being
-- confirmed against. Without this, nothing stopped a preview array
-- obtained under X-Connection-Id: A from being POSTed to /invoices/create
-- with X-Connection-Id: B — if B happens to have a customer with the same
-- QuickBooks id as A (the norm, not the exception), a real invoice would
-- be created in the wrong company using amounts computed for the other
-- one. Same idempotent single-use discipline as internal_action_tokens
-- (migration 0006): claimed via an UPDATE ... WHERE used_at IS NULL.
CREATE TABLE IF NOT EXISTS invoice_preparation (
  preparation_id     TEXT PRIMARY KEY,
  connection_id       TEXT NOT NULL,
  billing_period       TEXT NOT NULL,
  created_by           TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  verification_hash    TEXT NOT NULL,
  used_at               INTEGER
);

CREATE INDEX IF NOT EXISTS invoice_preparation_expires_idx ON invoice_preparation(expires_at);
CREATE INDEX IF NOT EXISTS invoice_preparation_connection_idx ON invoice_preparation(connection_id);
