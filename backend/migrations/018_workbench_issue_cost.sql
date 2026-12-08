ALTER TABLE garage_part_requests
    ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    ADD COLUMN IF NOT EXISTS unit_cost_at_issue NUMERIC(12, 2);