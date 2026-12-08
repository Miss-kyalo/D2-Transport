DO $$ BEGIN
    CREATE TYPE user_role AS ENUM (
        'Admin', 'HR', 'Accounts_Payable', 'Accounts_Receivable',
        'Dispatcher', 'FleetManager', 'Mechanic', 'Driver',
        'Manufacturer', 'Client', 'SpotClient', 'Middleman',
        'Auditor', 'GarageLead', 'PayrollOfficer'
    );
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'Middleman';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'Auditor';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'GarageLead';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'PayrollOfficer';

ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE users ADD COLUMN IF NOT EXISTS secondary_roles JSONB DEFAULT '[]';
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_read_only_auditor BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS garage_only_login BOOLEAN DEFAULT FALSE;

ALTER TABLE trucks ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS body_type VARCHAR(50) DEFAULT 'DropsideGuardrail';
ALTER TABLE trucks ADD COLUMN IF NOT EXISTS health_status VARCHAR(30) DEFAULT 'Roadworthy';

ALTER TABLE trips ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE trips ADD COLUMN IF NOT EXISTS current_location VARCHAR(150);
ALTER TABLE trips ADD COLUMN IF NOT EXISTS eta_timestamp TIMESTAMP;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS delay_status VARCHAR(100) DEFAULT 'OnTrack';
ALTER TABLE trips ADD COLUMN IF NOT EXISTS delay_reason TEXT;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS gps_status VARCHAR(30) DEFAULT 'Active';
ALTER TABLE trips ADD COLUMN IF NOT EXISTS last_gps_ping TIMESTAMP;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS middleman_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS dispatcher_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS distance_km DECIMAL(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS benchmark_l_per_km DECIMAL(6, 3) NOT NULL DEFAULT 0.780;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS expected_liters DECIMAL(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS actual_liters_taken DECIMAL(10, 2);
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS invoice_amount_kes DECIMAL(12, 2);
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS whatsapp_sent BOOLEAN DEFAULT FALSE;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMP;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS discrepancy_flagged BOOLEAN DEFAULT FALSE;
ALTER TABLE fuel_lpos ADD COLUMN IF NOT EXISTS discrepancy_notes TEXT;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

CREATE TABLE IF NOT EXISTS custom_roles (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    role_name VARCHAR(100) NOT NULL,
    base_role user_role NOT NULL,
    permissions JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tenant_id, role_name)
);

CREATE TABLE IF NOT EXISTS ooo_delegations (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    delegator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    delegatee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_type VARCHAR(50) NOT NULL,
    max_amount_kes DECIMAL(12, 2) DEFAULT 0,
    starts_at TIMESTAMP NOT NULL,
    ends_at TIMESTAMP NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS immutable_audit_logs (
    id BIGSERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    actor_roles JSONB NOT NULL DEFAULT '[]',
    action VARCHAR(120) NOT NULL,
    entity_type VARCHAR(80) NOT NULL,
    entity_id VARCHAR(100),
    reason TEXT,
    payload JSONB DEFAULT '{}',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS middleman_partner_links (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    middleman_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    partner_company_name VARCHAR(150) NOT NULL,
    is_difan_authorized BOOLEAN DEFAULT FALSE,
    partner_forwarded_link TEXT,
    can_view_tracking BOOLEAN DEFAULT FALSE,
    can_share_qr BOOLEAN DEFAULT FALSE,
    can_sync_accounting BOOLEAN DEFAULT FALSE,
    hide_margins_and_costs BOOLEAN DEFAULT TRUE,
    status VARCHAR(30) DEFAULT 'PendingApproval',
    approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS external_tracking_api_requests (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    middleman_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    partner_link_id INTEGER REFERENCES middleman_partner_links(id) ON DELETE SET NULL,
    provider_name VARCHAR(120) NOT NULL,
    endpoint_url TEXT NOT NULL,
    auth_config_ref VARCHAR(150),
    mapped_identifiers JSONB DEFAULT '[]',
    status VARCHAR(30) DEFAULT 'PendingBackendReview',
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS mileage_petty_cash_vouchers (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    voucher_number VARCHAR(60) UNIQUE NOT NULL,
    trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL,
    driver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    route_origin VARCHAR(150) NOT NULL,
    route_destination VARCHAR(150) NOT NULL,
    arrival_date DATE NOT NULL,
    offload_date DATE NOT NULL,
    trip_days INTEGER NOT NULL DEFAULT 1,
    ap_adjusted_days INTEGER,
    daily_rate_kes DECIMAL(10, 2) NOT NULL DEFAULT 2000.00,
    over_2000_flag BOOLEAN GENERATED ALWAYS AS (daily_rate_kes > 2000.00) STORED,
    total_amount_kes DECIMAL(12, 2) NOT NULL,
    dispatched_by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    dispatched_signed_at TIMESTAMP,
    receiver_signed_at TIMESTAMP,
    ap_reconciler_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ap_signed_at TIMESTAMP,
    is_mass_release BOOLEAN DEFAULT FALSE,
    release_status VARCHAR(40) DEFAULT 'HeldPendingSignatures',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS statutory_remittances (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    period_month VARCHAR(7) NOT NULL,
    statutory_type VARCHAR(50) NOT NULL,
    amount_kes DECIMAL(12, 2) NOT NULL,
    payment_date DATE NOT NULL,
    payment_narrative TEXT NOT NULL,
    receipt_file_url TEXT NOT NULL,
    period_date_matches BOOLEAN DEFAULT FALSE,
    narrative_matches BOOLEAN DEFAULT FALSE,
    verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    verified_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS employee_payroll_cycles (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    period_month VARCHAR(7) NOT NULL,
    basic_pay DECIMAL(12, 2) NOT NULL DEFAULT 0,
    housing_allowance DECIMAL(12, 2) NOT NULL DEFAULT 0,
    paid_off_days_amount DECIMAL(12, 2) NOT NULL DEFAULT 0,
    gross_pay DECIMAL(12, 2) NOT NULL DEFAULT 0,
    statutory_deductions DECIMAL(12, 2) NOT NULL DEFAULT 0,
    salary_advance_deduction DECIMAL(12, 2) NOT NULL DEFAULT 0,
    net_pay DECIMAL(12, 2) NOT NULL DEFAULT 0,
    payslip_generated BOOLEAN DEFAULT FALSE,
    payslip_signed_at TIMESTAMP,
    consent_signed_at TIMESTAMP,
    advance_requested_kes DECIMAL(12, 2) DEFAULT 0,
    advance_requested_at TIMESTAMP,
    salary_dispute_filed_at TIMESTAMP,
    other_dispute_notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tenant_id, user_id, period_month)
);

CREATE TABLE IF NOT EXISTS period_close_locks (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    period_month VARCHAR(7) NOT NULL,
    target_close_date DATE NOT NULL,
    status VARCHAR(30) DEFAULT 'Open',
    locked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    locked_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tenant_id, period_month)
);

CREATE TABLE IF NOT EXISTS boss_decision_memory (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    topic_key VARCHAR(80) NOT NULL,
    context_ref VARCHAR(120),
    decision_summary TEXT NOT NULL,
    rationale TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS garage_handover_records (
    id SERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL,
    work_order_id INTEGER NOT NULL,
    mechanic_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    supervisor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    disbursed_serial_no VARCHAR(120),
    replacement_serial_no VARCHAR(120),
    serial_matched BOOLEAN DEFAULT FALSE,
    is_new_client BOOLEAN DEFAULT FALSE,
    client_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    quote_status VARCHAR(40) DEFAULT 'DraftByMechanic',
    client_choice VARCHAR(30),
    qr_token VARCHAR(120) UNIQUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_tenant_role ON users(tenant_id, role);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_status ON trips(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_middleman ON trips(middleman_id);
CREATE INDEX IF NOT EXISTS idx_fuel_lpos_tenant_flag ON fuel_lpos(tenant_id, discrepancy_flagged);
CREATE INDEX IF NOT EXISTS idx_mileage_vouchers_tenant_status ON mileage_petty_cash_vouchers(tenant_id, release_status);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_status ON invoices(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON immutable_audit_logs(tenant_id, created_at DESC);