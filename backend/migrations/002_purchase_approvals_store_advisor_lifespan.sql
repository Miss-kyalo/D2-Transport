CREATE TABLE IF NOT EXISTS purchase_approval_requests (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    request_no VARCHAR(40) UNIQUE NOT NULL,
    item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
    item_name VARCHAR(140) NOT NULL,
    category VARCHAR(50) NOT NULL DEFAULT 'Spares & Consumables',
    department_source VARCHAR(30) NOT NULL DEFAULT 'GARAGE',
    supplier_name VARCHAR(140) NOT NULL,
    quantity NUMERIC(12, 2) NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
    total_amount NUMERIC(14, 2) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'KES',
    reason_needed TEXT NOT NULL,
    requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(25) NOT NULL DEFAULT 'Pending', -- 'Pending' | 'Approved' | 'Rejected'
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    review_notes TEXT,
    reviewed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS store_item_performance (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    normalized_item VARCHAR(140) NOT NULL,
    display_item_name VARCHAR(140) NOT NULL,
    store_name VARCHAR(140) NOT NULL,
    category VARCHAR(50) NOT NULL DEFAULT 'Spares & Consumables',
    unit_price NUMERIC(12, 2) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'KES',
    etims_ref VARCHAR(60),
    recorded_date DATE NOT NULL DEFAULT CURRENT_DATE,
    observed_lifespan_days INTEGER,
    observed_lifespan_km NUMERIC(12, 1),
    failure_or_quality_notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vehicle_part_lifespan_log (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
    vehicle_role VARCHAR(15) NOT NULL DEFAULT 'TRACTOR', -- 'TRACTOR' | 'TRAILER'
    job_card_id INTEGER REFERENCES job_cards(id) ON DELETE SET NULL,
    part_name VARCHAR(140) NOT NULL,
    sku_or_part_no VARCHAR(60),
    store_or_brand VARCHAR(120),
    fitted_date DATE NOT NULL DEFAULT CURRENT_DATE,
    fitted_odometer_km NUMERIC(12, 1) DEFAULT 0,
    replaced_date DATE,
    replaced_odometer_km NUMERIC(12, 1),
    service_days INTEGER,
    service_km NUMERIC(12, 1),
    reason_for_fault TEXT NOT NULL,
    reason_for_change TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'Active', -- 'Active' | 'Replaced'
    recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE purchase_approval_requests ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE store_item_performance ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE vehicle_part_lifespan_log ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

CREATE INDEX IF NOT EXISTS idx_purchase_approvals_tenant_status ON purchase_approval_requests (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_store_perf_item ON store_item_performance (tenant_id, normalized_item);
CREATE INDEX IF NOT EXISTS idx_lifespan_vehicle ON vehicle_part_lifespan_log (tenant_id, vehicle_id, fitted_date DESC);