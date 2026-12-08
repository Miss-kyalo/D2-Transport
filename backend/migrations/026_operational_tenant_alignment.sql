DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'accounts_payable',
        'auth_sessions',
        'bank_ledger_entries',
        'clients',
        'container_inspections',
        'container_movements',
        'containers',
        'daily_fleet_mileage',
        'depot_licenses',
        'driver_pre_arrival_alerts',
        'email_mfa_challenges',
        'employee_documents',
        'fuel_reconciliations',
        'garage_bays',
        'garage_part_requests',
        'garage_work_orders',
        'inspection_pins_3d',
        'inventory_items',
        'inventory_movements',
        'job_cards',
        'leave_off_requests',
        'mpesa_payments',
        'payroll_records',
        'petty_cash_actual_items',
        'petty_cash_requested_items',
        'petty_cash_vouchers',
        'purchase_approval_requests',
        'stock_movements',
        'store_item_performance',
        'truck_compliance_docs',
        'vehicle_part_lifespan_log',
        'vehicles'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100)', table_name);
    END LOOP;
END $$;

UPDATE trips
SET tracking_code = 'DFL-' || UPPER(REPLACE(gen_random_uuid()::text, '-', ''))
WHERE tracking_code ~ '^DFL-[0-9]{6}$';

ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS unit_of_measure VARCHAR(20) NOT NULL DEFAULT 'PCS';
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS bin_location VARCHAR(40);

UPDATE auth_sessions s
SET tenant_id = u.tenant_id
FROM users u
WHERE s.user_id = u.id AND s.tenant_id IS NULL;

UPDATE bank_ledger_entries b
SET tenant_id = u.tenant_id
FROM users u
WHERE b.recorded_by = u.id AND b.tenant_id IS NULL;

UPDATE container_inspections i
SET tenant_id = c.tenant_id
FROM containers c
WHERE i.container_id = c.id AND i.tenant_id IS NULL;

UPDATE container_movements m
SET tenant_id = c.tenant_id
FROM containers c
WHERE m.container_id = c.id AND m.tenant_id IS NULL;

UPDATE containers c
SET tenant_id = t.tenant_id
FROM trips t
WHERE c.current_trip_id = t.id AND c.tenant_id IS NULL;

UPDATE daily_fleet_mileage m
SET tenant_id = t.tenant_id
FROM trucks t
WHERE m.truck_id = t.id AND m.tenant_id IS NULL;

UPDATE driver_pre_arrival_alerts a
SET tenant_id = t.tenant_id
FROM trucks t
WHERE a.truck_id = t.id AND a.tenant_id IS NULL;

UPDATE driver_pre_arrival_alerts a
SET tenant_id = u.tenant_id
FROM users u
WHERE a.driver_id = u.id AND a.tenant_id IS NULL;

UPDATE email_mfa_challenges c
SET tenant_id = u.tenant_id
FROM users u
WHERE c.user_id = u.id AND c.tenant_id IS NULL;

UPDATE employee_documents d
SET tenant_id = u.tenant_id
FROM users u
WHERE d.user_id = u.id AND d.tenant_id IS NULL;

UPDATE fuel_reconciliations f
SET tenant_id = tr.tenant_id
FROM trips tr
WHERE f.trip_id = tr.id AND f.tenant_id IS NULL;

UPDATE fuel_reconciliations f
SET tenant_id = t.tenant_id
FROM trucks t
WHERE f.truck_id = t.id AND f.tenant_id IS NULL;

UPDATE fuel_reconciliations f
SET tenant_id = u.tenant_id
FROM users u
WHERE f.recorded_by = u.id AND f.tenant_id IS NULL;

UPDATE garage_part_requests p
SET tenant_id = w.tenant_id
FROM garage_work_orders w
WHERE p.work_order_id = w.id AND p.tenant_id IS NULL;

UPDATE garage_part_requests p
SET tenant_id = i.tenant_id
FROM inventory_items i
WHERE p.item_id = i.id AND p.tenant_id IS NULL;

UPDATE garage_work_orders w
SET tenant_id = j.tenant_id
FROM job_cards j
WHERE w.job_card_id = j.id AND w.tenant_id IS NULL;

UPDATE garage_work_orders w
SET tenant_id = t.tenant_id
FROM trucks t
WHERE w.truck_id = t.id AND w.tenant_id IS NULL;

UPDATE garage_work_orders w
SET tenant_id = u.tenant_id
FROM users u
WHERE w.created_by = u.id AND w.tenant_id IS NULL;

UPDATE inspection_pins_3d p
SET tenant_id = j.tenant_id
FROM job_cards j
WHERE p.job_card_id = j.id AND p.tenant_id IS NULL;

UPDATE inventory_movements m
SET tenant_id = w.tenant_id
FROM garage_work_orders w
WHERE m.work_order_id = w.id AND m.tenant_id IS NULL;

UPDATE inventory_movements m
SET tenant_id = t.tenant_id
FROM trucks t
WHERE m.truck_id = t.id AND m.tenant_id IS NULL;

UPDATE inventory_movements m
SET tenant_id = i.tenant_id
FROM inventory_items i
WHERE m.item_id = i.id AND m.tenant_id IS NULL;

UPDATE job_cards j
SET tenant_id = c.tenant_id
FROM clients c
WHERE j.client_id = c.id AND j.tenant_id IS NULL;

UPDATE leave_off_requests r
SET tenant_id = u.tenant_id
FROM users u
WHERE r.user_id = u.id AND r.tenant_id IS NULL;

UPDATE mpesa_payments p
SET tenant_id = j.tenant_id
FROM job_cards j
WHERE p.job_card_id = j.id AND p.tenant_id IS NULL;

UPDATE payroll_records r
SET tenant_id = u.tenant_id
FROM users u
WHERE r.user_id = u.id AND r.tenant_id IS NULL;

UPDATE petty_cash_vouchers v
SET tenant_id = u.tenant_id
FROM users u
WHERE v.requested_by = u.id AND v.tenant_id IS NULL;

UPDATE petty_cash_requested_items i
SET tenant_id = v.tenant_id
FROM petty_cash_vouchers v
WHERE i.voucher_id = v.id AND i.tenant_id IS NULL;

UPDATE petty_cash_actual_items i
SET tenant_id = v.tenant_id
FROM petty_cash_vouchers v
WHERE i.voucher_id = v.id AND i.tenant_id IS NULL;

UPDATE purchase_approval_requests r
SET tenant_id = u.tenant_id
FROM users u
WHERE r.requested_by = u.id AND r.tenant_id IS NULL;

UPDATE accounts_payable a
SET tenant_id = u.tenant_id
FROM users u
WHERE a.created_by = u.id AND a.tenant_id IS NULL;

UPDATE stock_movements m
SET tenant_id = j.tenant_id
FROM job_cards j
WHERE m.job_card_id = j.id AND m.tenant_id IS NULL;

UPDATE stock_movements m
SET tenant_id = w.tenant_id
FROM garage_work_orders w
WHERE m.work_order_id = w.id AND m.tenant_id IS NULL;

UPDATE stock_movements m
SET tenant_id = i.tenant_id
FROM inventory_items i
WHERE m.item_id = i.id AND m.tenant_id IS NULL;

UPDATE truck_compliance_docs d
SET tenant_id = t.tenant_id
FROM trucks t
WHERE d.truck_id = t.id AND d.tenant_id IS NULL;

UPDATE vehicle_part_lifespan_log l
SET tenant_id = v.tenant_id
FROM vehicles v
WHERE l.vehicle_id = v.id AND l.tenant_id IS NULL;

UPDATE vehicle_part_lifespan_log l
SET tenant_id = j.tenant_id
FROM job_cards j
WHERE l.job_card_id = j.id AND l.tenant_id IS NULL;

UPDATE vehicles v
SET tenant_id = c.tenant_id
FROM clients c
WHERE v.client_id = c.id AND v.tenant_id IS NULL;

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'accounts_payable',
        'auth_sessions',
        'bank_ledger_entries',
        'clients',
        'container_inspections',
        'container_movements',
        'containers',
        'daily_fleet_mileage',
        'depot_licenses',
        'driver_pre_arrival_alerts',
        'email_mfa_challenges',
        'employee_documents',
        'fuel_reconciliations',
        'garage_bays',
        'garage_part_requests',
        'garage_work_orders',
        'inspection_pins_3d',
        'inventory_items',
        'inventory_movements',
        'job_cards',
        'leave_off_requests',
        'mpesa_payments',
        'payroll_records',
        'petty_cash_actual_items',
        'petty_cash_requested_items',
        'petty_cash_vouchers',
        'purchase_approval_requests',
        'stock_movements',
        'store_item_performance',
        'truck_compliance_docs',
        'vehicle_part_lifespan_log',
        'vehicles'
    ] LOOP
        EXECUTE format(
            'UPDATE %I SET tenant_id = %L WHERE tenant_id IS NULL',
            table_name,
            'default_tenant'
        );
        EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', table_name);
        EXECUTE format(
            'CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id)',
            'idx_' || table_name || '_tenant_id',
            table_name
        );
    END LOOP;
END $$;

ALTER TABLE inventory_items DROP CONSTRAINT IF EXISTS inventory_items_sku_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_items_tenant_sku
    ON inventory_items (tenant_id, sku);

ALTER TABLE garage_bays DROP CONSTRAINT IF EXISTS garage_bays_bay_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_garage_bays_tenant_code
    ON garage_bays (tenant_id, bay_code);

INSERT INTO garage_bays (tenant_id, bay_code, bay_name, specialty, is_active)
SELECT DISTINCT u.tenant_id, b.bay_code, b.bay_name, b.specialty, b.is_active
FROM users u
CROSS JOIN garage_bays b
WHERE u.tenant_id <> 'default_tenant'
  AND b.tenant_id = 'default_tenant'
ON CONFLICT (tenant_id, bay_code) DO NOTHING;

UPDATE garage_work_orders wo
SET bay_id = tenant_bay.id
FROM garage_bays default_bay
JOIN garage_bays tenant_bay ON tenant_bay.bay_code = default_bay.bay_code
WHERE wo.bay_id = default_bay.id
  AND default_bay.tenant_id = 'default_tenant'
  AND tenant_bay.tenant_id = wo.tenant_id
  AND wo.tenant_id <> 'default_tenant';

CREATE OR REPLACE FUNCTION prevent_immutable_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'immutable_audit_logs cannot be updated or deleted';
END;
$$;

DROP TRIGGER IF EXISTS immutable_audit_logs_no_mutation ON immutable_audit_logs;
CREATE TRIGGER immutable_audit_logs_no_mutation
BEFORE UPDATE OR DELETE ON immutable_audit_logs
FOR EACH ROW EXECUTE FUNCTION prevent_immutable_audit_log_mutation();
