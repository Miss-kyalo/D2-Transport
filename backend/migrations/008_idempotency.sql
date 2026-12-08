ALTER TABLE inspection_pins_3d
  ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT UNIQUE;

ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT UNIQUE;

CREATE INDEX IF NOT EXISTS idx_inspection_pins_tenant_idempotency ON inspection_pins_3d(tenant_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_idempotency ON stock_movements(tenant_id, idempotency_key);