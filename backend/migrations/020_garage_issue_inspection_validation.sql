ALTER TABLE stock_movements
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS inspection_pin_id BIGINT REFERENCES inspection_pins_3d(id) ON DELETE SET NULL;

ALTER TABLE inspection_pins_3d
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE garage_work_orders
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS job_card_id BIGINT REFERENCES job_cards(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_stock_movements_inspection_pin
    ON stock_movements (inspection_pin_id)
    WHERE inspection_pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_garage_work_orders_tenant_job_card
    ON garage_work_orders (tenant_id, job_card_id)
    WHERE job_card_id IS NOT NULL;