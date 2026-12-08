CREATE TABLE IF NOT EXISTS petty_cash_requested_items (
    id BIGSERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    voucher_id INTEGER NOT NULL REFERENCES petty_cash_vouchers(id) ON DELETE CASCADE,
    item_name VARCHAR(140) NOT NULL,
    requested_quantity NUMERIC(12, 2) NOT NULL CHECK (requested_quantity > 0),
    expected_unit_price NUMERIC(12, 2) CHECK (expected_unit_price IS NULL OR expected_unit_price >= 0),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (voucher_id, id)
);

CREATE TABLE IF NOT EXISTS petty_cash_actual_items (
    id BIGSERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    voucher_id INTEGER NOT NULL REFERENCES petty_cash_vouchers(id) ON DELETE CASCADE,
    requested_item_id BIGINT,
    item_name VARCHAR(140) NOT NULL,
    actual_quantity NUMERIC(12, 2) NOT NULL CHECK (actual_quantity > 0),
    actual_unit_price NUMERIC(12, 2) NOT NULL CHECK (actual_unit_price >= 0),
    supplier_name VARCHAR(140) NOT NULL,
    recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (voucher_id, requested_item_id)
        REFERENCES petty_cash_requested_items(voucher_id, id) ON DELETE CASCADE
);

ALTER TABLE petty_cash_requested_items
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

ALTER TABLE petty_cash_actual_items
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

CREATE INDEX IF NOT EXISTS idx_petty_cash_requested_items_voucher
    ON petty_cash_requested_items (tenant_id, voucher_id, id);

CREATE INDEX IF NOT EXISTS idx_petty_cash_actual_items_voucher
    ON petty_cash_actual_items (tenant_id, voucher_id, requested_item_id, id);