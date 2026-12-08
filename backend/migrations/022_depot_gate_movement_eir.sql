ALTER TABLE container_movements
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS movement_details JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE container_inspections
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS condition_status VARCHAR(30);

CREATE INDEX IF NOT EXISTS idx_container_movements_tenant_type
    ON container_movements (tenant_id, movement_type, created_at DESC);