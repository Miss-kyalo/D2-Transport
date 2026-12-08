ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE trips ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

CREATE INDEX IF NOT EXISTS idx_users_tenant_role ON users(tenant_id, role);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_status ON trips(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_middleman ON trips(tenant_id, middleman_id);
CREATE INDEX IF NOT EXISTS idx_fuel_lpos_tenant_flag ON fuel_lpos(tenant_id, discrepancy_flagged);
CREATE INDEX IF NOT EXISTS idx_mileage_vouchers_tenant_status ON mileage_petty_cash_vouchers(tenant_id, release_status);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_status ON invoices(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON immutable_audit_logs(tenant_id, created_at DESC);