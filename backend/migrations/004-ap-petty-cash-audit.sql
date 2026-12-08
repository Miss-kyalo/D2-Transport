CREATE TABLE IF NOT EXISTS accounts_payable (
    id BIGSERIAL PRIMARY KEY,
    tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant',
    bill_no VARCHAR(40) NOT NULL UNIQUE,
    supplier_name VARCHAR(140) NOT NULL,
    department_source VARCHAR(30) NOT NULL DEFAULT 'GENERAL',
    expense_type VARCHAR(60) NOT NULL DEFAULT 'Other',
    etims_invoice_no VARCHAR(60),
    currency VARCHAR(10) NOT NULL DEFAULT 'KES',
    bill_amount NUMERIC(14, 2) NOT NULL CHECK (bill_amount >= 0),
    amount_paid NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0 AND amount_paid <= bill_amount),
    status VARCHAR(25) NOT NULL DEFAULT 'Unpaid'
        CHECK (status IN ('Unpaid', 'Partially Paid', 'Paid', 'Overdue')),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE accounts_payable ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100) NOT NULL DEFAULT 'default_tenant';

ALTER TABLE petty_cash_vouchers
    ADD COLUMN IF NOT EXISTS ap_audit_status VARCHAR(25) NOT NULL DEFAULT 'Pending AP Audit', -- 'Pending AP Audit' | 'Audit Passed' | 'Discrepancy Flagged'
    ADD COLUMN IF NOT EXISTS ap_audit_notes TEXT,
    ADD COLUMN IF NOT EXISTS ap_audited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS ap_audited_at TIMESTAMP,
    ADD COLUMN IF NOT EXISTS posted_to_ap_bill_id BIGINT REFERENCES accounts_payable(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_ap_tenant_status ON accounts_payable (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_pcv_status_ap_audit ON petty_cash_vouchers (status, ap_audit_status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pcv_ap_bill_unique
    ON petty_cash_vouchers (posted_to_ap_bill_id)
    WHERE posted_to_ap_bill_id IS NOT NULL;