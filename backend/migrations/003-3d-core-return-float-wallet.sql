CREATE TABLE IF NOT EXISTS fleet_float_wallet_txns (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    txn_date DATE NOT NULL DEFAULT CURRENT_DATE,
    fleet_manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    txn_type VARCHAR(25) NOT NULL, -- 'TOP_UP' | 'DISBURSE' | 'CHANGE_RETURN' | 'ADJUSTMENT'
    voucher_id INTEGER REFERENCES petty_cash_vouchers(id) ON DELETE SET NULL,
    reference_no VARCHAR(80) NOT NULL,
    description TEXT NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS daily_petty_cash_closeouts (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    closeout_date DATE NOT NULL DEFAULT CURRENT_DATE,
    fleet_manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    opening_balance NUMERIC(12, 2) NOT NULL DEFAULT 0,
    top_ups_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
    disbursed_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
    verified_etims_spent NUMERIC(12, 2) NOT NULL DEFAULT 0,
    unaccounted_pending NUMERIC(12, 2) NOT NULL DEFAULT 0,
    closing_wallet_balance NUMERIC(12, 2) NOT NULL DEFAULT 0,
    status VARCHAR(25) NOT NULL DEFAULT 'Submitted to Boss', -- 'Submitted to Boss' | 'Boss Verified'
    boss_verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    boss_verified_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tenant_id, closeout_date)
);

ALTER TABLE fleet_float_wallet_txns ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE daily_petty_cash_closeouts ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

CREATE INDEX IF NOT EXISTS idx_float_wallet_txns_tenant_date ON fleet_float_wallet_txns (tenant_id, txn_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_closeouts_tenant_date ON daily_petty_cash_closeouts (tenant_id, closeout_date DESC);