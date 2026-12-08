ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'Boss';

CREATE TABLE IF NOT EXISTS driver_pre_arrival_alerts (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    truck_id INTEGER REFERENCES trucks(id) ON DELETE CASCADE,
    driver_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    current_odometer NUMERIC(12, 1) NOT NULL,
    fault_system VARCHAR(60) NOT NULL,
    driver_description TEXT NOT NULL,
    requested_spares TEXT,
    eta_at_yard TIMESTAMP,
    kit_prepared BOOLEAN DEFAULT FALSE,
    prepared_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(25) NOT NULL DEFAULT 'Incoming',
    reported_for_name VARCHAR(120),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE driver_pre_arrival_alerts
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS reported_for_name VARCHAR(120);

CREATE INDEX IF NOT EXISTS idx_pre_arrival_alerts_tenant_status
    ON driver_pre_arrival_alerts (tenant_id, status, created_at DESC);