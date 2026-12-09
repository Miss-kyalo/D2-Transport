CREATE TABLE IF NOT EXISTS fuel_statements (
    id bigserial PRIMARY KEY,
    tenant_id text NOT NULL DEFAULT 'default_tenant',
    statement_ref text,
    fuel_date text,
    truck_plate text NOT NULL,
    driver_name text,
    lpo_number text,
    distance_km numeric(12,2) NOT NULL DEFAULT 0,
    lpo_liters numeric(12,2) NOT NULL DEFAULT 0,
    actual_liters_taken numeric(12,2),
    lpo_total_cost_kes numeric(14,2) NOT NULL DEFAULT 0,
    invoice_amount_kes numeric(14,2),
    benchmark_rate_l_per_km numeric(8,4) NOT NULL DEFAULT 0.78,
    expected_liters numeric(12,2) NOT NULL DEFAULT 0,
    variance_liters numeric(12,2),
    variance_percent numeric(8,2),
    discrepancy_flagged boolean NOT NULL DEFAULT false,
    discrepancy_notes text,
    reconciliation_status text NOT NULL DEFAULT 'PendingReview',
    ai_assisted boolean NOT NULL DEFAULT false,
    ai_confidence numeric(5,4),
    ai_suggestion text,
    created_by integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fuel_statements_tenant_id ON fuel_statements (tenant_id);
CREATE INDEX IF NOT EXISTS idx_fuel_statements_fuel_date ON fuel_statements (tenant_id, fuel_date);