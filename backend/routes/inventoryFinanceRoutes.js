const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');
const { evaluateFuelReconciliation } = require('../utils/fuelAndVoucherRules');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.use(verifyToken);

router.get(
    '/command-center',
    requireAnyDomainRole('Admin', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'PayrollOfficer', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const [
                stockSummary,
                lowStock,
                unreturnedCores,
                incomingAlerts,
                mechanicPerformance,
                fuelFlags,
                pettyCashPending,
                bankSummary
            ] = await Promise.all([
                pool.query(
                    `SELECT COUNT(*)::int AS sku_count,
                            COALESCE(SUM(qty_on_hand * unit_cost), 0)::numeric(14,2) AS stock_value
                     FROM inventory_items
                     WHERE tenant_id = $1`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT *, part_name AS item_name, qty_on_hand AS quantity_on_hand,
                            requires_core_return AS requires_old_core
                     FROM inventory_items
                     WHERE tenant_id = $1 AND qty_on_hand <= reorder_level
                     ORDER BY qty_on_hand ASC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT im.*, ii.sku, ii.part_name AS item_name, wo.wo_number, t.plate_number
                     FROM inventory_movements im
                     JOIN inventory_items ii ON im.item_id = ii.id AND ii.tenant_id = im.tenant_id
                     LEFT JOIN garage_work_orders wo ON im.work_order_id = wo.id AND wo.tenant_id = im.tenant_id
                     LEFT JOIN trucks t ON im.truck_id = t.id AND t.tenant_id = im.tenant_id
                     WHERE im.tenant_id = $1
                       AND ii.requires_core_return = TRUE
                       AND im.movement_type = 'ISSUE'
                       AND im.old_core_returned = FALSE
                     ORDER BY im.created_at DESC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT a.*, t.plate_number, u.name AS driver_name
                     FROM driver_pre_arrival_alerts a
                     LEFT JOIN trucks t ON a.truck_id = t.id AND t.tenant_id = a.tenant_id
                     LEFT JOIN users u ON a.driver_id = u.id AND u.tenant_id = a.tenant_id
                     WHERE a.tenant_id = $1 AND a.status != 'Arrived & Closed'
                     ORDER BY a.created_at DESC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT u.id, u.name,
                            COUNT(wo.id)::int AS total_jobs,
                            COUNT(wo.id) FILTER (WHERE wo.status IN ('Completed', 'Released'))::int AS completed_jobs,
                            COALESCE(AVG(wo.idle_minutes), 0)::int AS avg_idle_minutes
                     FROM users u
                     LEFT JOIN garage_work_orders wo
                       ON wo.assigned_mechanic_id = u.id AND wo.tenant_id = u.tenant_id
                     WHERE u.tenant_id = $1 AND u.role IN ('Mechanic', 'GarageLead')
                     GROUP BY u.id, u.name
                     ORDER BY avg_idle_minutes ASC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT f.*, t.plate_number, tr.tracking_code
                     FROM fuel_reconciliations f
                     LEFT JOIN trucks t ON f.truck_id = t.id AND t.tenant_id = f.tenant_id
                     LEFT JOIN trips tr ON f.trip_id = tr.id AND tr.tenant_id = f.tenant_id
                     WHERE f.tenant_id = $1 AND f.audit_status != 'Verified'
                     ORDER BY f.fuel_date DESC
                     LIMIT 25`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT v.*, u.name AS requester_name
                     FROM petty_cash_vouchers v
                     JOIN users u ON v.requested_by = u.id AND u.tenant_id = v.tenant_id
                     WHERE v.tenant_id = $1 AND v.status != 'Reconciled'
                     ORDER BY v.created_at DESC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT currency,
                            COALESCE(SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END), 0)::numeric(14,2) AS net_balance,
                            COUNT(*) FILTER (WHERE reconciled = FALSE)::int AS unreconciled_count
                     FROM bank_ledger_entries
                     WHERE tenant_id = $1
                     GROUP BY currency`,
                    [tenantId]
                )
            ]);

            res.json(stripRestrictedFinanceFields({
                inventory: {
                    summary: stockSummary.rows[0],
                    low_stock: lowStock.rows,
                    unreturned_cores: unreturnedCores.rows
                },
                workshop: {
                    incoming_alerts: incomingAlerts.rows,
                    mechanic_performance: mechanicPerformance.rows
                },
                finance: {
                    fuel_flags: fuelFlags.rows,
                    open_petty_cash: pettyCashPending.rows,
                    bank_balances: bankSummary.rows
                }
            }, actorRoles));
        } catch (err) {
            res.status(500).json({ error: 'Failed to load executive command center.' });
        }
    }
);

router.post('/pre-arrival-alerts', async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { truck_id, current_odometer, fault_system, driver_description, requested_spares, eta_at_yard } = req.body || {};

        if (!truck_id || !fault_system || !driver_description) {
            return res.status(400).json({ error: 'truck_id, fault_system, and driver_description are required.' });
        }

        const truckCheck = await pool.query(
            `SELECT id FROM trucks WHERE id = $1 AND tenant_id = $2`,
            [truck_id, tenantId]
        );
        if (!truckCheck.rows.length) {
            return res.status(404).json({ error: 'Truck not found in this tenant.' });
        }

        const created = await pool.query(
            `INSERT INTO driver_pre_arrival_alerts
             (tenant_id, truck_id, driver_id, current_odometer, fault_system, driver_description, requested_spares, eta_at_yard)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *`,
            [tenantId, truck_id, req.user.id, Number(current_odometer || 0), fault_system, driver_description, requested_spares || '', eta_at_yard || null]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'PRE_ARRIVAL_ALERT_CREATED',
            entityType: 'driver_pre_arrival_alerts',
            entityId: created.rows[0].id,
            reason: driver_description,
            payload: { truck_id, fault_system, eta_at_yard: eta_at_yard || null }
        });

        res.status(201).json({ message: 'Pre-arrival fault & spares prep alert sent to Garage & Store.', alert: created.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to submit pre-arrival fault alert.' });
    }
});

router.patch(
    '/pre-arrival-alerts/:id/prep',
    requireAnyDomainRole('Admin', 'FleetManager', 'Mechanic', 'GarageLead', 'Storekeeper'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { id } = req.params;
            const { kit_prepared = true, status = 'Spares Staged' } = req.body || {};

            const updated = await pool.query(
                `UPDATE driver_pre_arrival_alerts
                 SET kit_prepared = $1, status = $2, prepared_by = $3
                 WHERE id = $4 AND tenant_id = $5
                 RETURNING *`,
                [Boolean(kit_prepared), status, req.user.id, id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Pre-arrival alert not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PRE_ARRIVAL_ALERT_PREPPED',
                entityType: 'driver_pre_arrival_alerts',
                entityId: id,
                reason: `Marked ${status}`,
                payload: { kit_prepared: Boolean(kit_prepared), status }
            });

            res.json({ message: 'Spares prep status updated.', alert: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to update pre-arrival spares prep.' });
        }
    }
);

router.patch(
    '/work-orders/:id/clock-in',
    requireAnyDomainRole('Mechanic', 'GarageLead', 'Admin', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { id } = req.params;

            const woRes = await pool.query(
                `SELECT * FROM garage_work_orders WHERE id = $1 AND tenant_id = $2`,
                [id, tenantId]
            );
            if (woRes.rows.length === 0) return res.status(404).json({ error: 'Work order not found.' });
            const wo = woRes.rows[0];

            const now = new Date();
            const createdAt = new Date(wo.created_at);
            const idleMinutes = Math.max(0, Math.round((now - createdAt) / 60000));

            const updated = await pool.query(
                `UPDATE garage_work_orders
                 SET status = 'In Bay',
                     assigned_mechanic_id = COALESCE(assigned_mechanic_id, $1),
                     work_started_at = COALESCE(work_started_at, $2),
                     idle_minutes = CASE WHEN work_started_at IS NULL THEN $3 ELSE idle_minutes END
                 WHERE id = $4 AND tenant_id = $5
                 RETURNING *`,
                [req.user.id, now, idleMinutes, id, tenantId]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'GARAGE_WORK_ORDER_CLOCK_IN',
                entityType: 'garage_work_orders',
                entityId: id,
                reason: `Clocked into ${wo.wo_number}`,
                payload: { wo_number: wo.wo_number, idle_minutes: idleMinutes }
            });

            res.json({ message: `Clocked into ${wo.wo_number} (Response lag: ${idleMinutes} mins).`, work_order: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to clock into work order.' });
        }
    }
);

router.get(
    '/inventory/items',
    requireAnyDomainRole('Admin', 'Storekeeper', 'Mechanic', 'GarageLead', 'FleetManager', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const result = await pool.query(
                `SELECT *, part_name AS item_name, qty_on_hand AS quantity_on_hand,
                        requires_core_return AS requires_old_core
                 FROM inventory_items WHERE tenant_id = $1 ORDER BY part_name ASC`,
                [tenantId]
            );
            res.json({ items: stripRestrictedFinanceFields(result.rows, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load inventory catalog.' });
        }
    }
);

router.post(
    '/inventory/items',
    requireAnyDomainRole('Admin', 'Storekeeper'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                sku,
                item_name,
                category,
                unit_of_measure = 'PCS',
                unit_cost = 0,
                quantity_on_hand = 0,
                reorder_level = 2,
                bin_location = '',
                requires_old_core = false
            } = req.body || {};
            const openingQuantity = Number(quantity_on_hand);
            const itemCost = Number(unit_cost);
            const reorderLevel = Number(reorder_level);

            if (!sku || !String(sku).trim() || !item_name || !String(item_name).trim() || !category) {
                return res.status(400).json({ error: 'SKU, item name, and category are required.' });
            }
            if (
                !Number.isInteger(openingQuantity) ||
                openingQuantity < 0 ||
                !Number.isInteger(reorderLevel) ||
                reorderLevel < 0 ||
                !Number.isFinite(itemCost) ||
                itemCost < 0
            ) {
                return res.status(400).json({ error: 'Opening quantity, reorder level, and unit cost must be valid non-negative values.' });
            }
            if (typeof requires_old_core !== 'boolean') {
                return res.status(400).json({ error: 'requires_old_core must be a boolean.' });
            }

            const normalizedSku = String(sku).trim().toUpperCase();
            const inserted = await pool.query(
                `INSERT INTO inventory_items
                 (tenant_id, sku, part_name, category, unit_of_measure, unit_cost, qty_on_hand, reorder_level,
                  bin_location, requires_core_return, selling_price)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0)
                 RETURNING *, part_name AS item_name, qty_on_hand AS quantity_on_hand,
                             requires_core_return AS requires_old_core`,
                [
                    tenantId,
                    normalizedSku,
                    String(item_name).trim(),
                    category,
                    unit_of_measure,
                    itemCost,
                    openingQuantity,
                    reorderLevel,
                    bin_location,
                    requires_old_core
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'INVENTORY_ITEM_REGISTERED',
                entityType: 'inventory_items',
                entityId: inserted.rows[0].id,
                reason: `Registered SKU ${normalizedSku}`,
                payload: { sku: normalizedSku, item_name: String(item_name).trim(), quantity_on_hand: openingQuantity }
            });

            res.status(201).json({ message: 'Inventory item registered.', item: inserted.rows[0] });
        } catch (err) {
            if (err?.code === '23505') {
                return res.status(409).json({ error: 'An inventory item with this SKU already exists.' });
            }
            res.status(500).json({ error: 'Failed to register inventory item.' });
        }
    }
);

router.post(
    '/inventory/movements',
    requireAnyDomainRole('Admin', 'Storekeeper'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                item_id,
                movement_type,
                quantity,
                unit_cost,
                department_source = 'GARAGE',
                work_order_id = null,
                truck_id = null,
                supplier_name = '',
                etims_invoice_no = '',
                old_core_returned = false,
                notes = ''
            } = req.body || {};

            const qty = Number(quantity);
            const itemId = Number(item_id);
            const workOrderId = work_order_id == null || work_order_id === '' ? null : Number(work_order_id);
            const truckId = truck_id == null || truck_id === '' ? null : Number(truck_id);
            if (!Number.isInteger(itemId) || itemId <= 0 ||
                !Number.isInteger(qty) || qty <= 0 ||
                (workOrderId !== null && (!Number.isInteger(workOrderId) || workOrderId <= 0)) ||
                (truckId !== null && (!Number.isInteger(truckId) || truckId <= 0)) ||
                !['STOCK_IN', 'ISSUE', 'RETURN'].includes(movement_type)) {
                return res.status(400).json({ error: 'A valid item, whole-number quantity, movement type, and optional asset IDs are required.' });
            }

            if (movement_type === 'STOCK_IN' && !String(etims_invoice_no || '').trim()) {
                return res.status(400).json({ error: 'KRA eTIMS Invoice Number is required for all spare parts purchases.' });
            }

            await client.query('BEGIN');
            const itemRes = await client.query(
                `SELECT *, part_name AS item_name, qty_on_hand AS quantity_on_hand
                 FROM inventory_items WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
                [itemId, tenantId]
            );
            if (itemRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Inventory item not found.' });
            }
            const item = itemRes.rows[0];

            for (const [table, id] of [['garage_work_orders', workOrderId], ['trucks', truckId]]) {
                if (id === null) continue;
                const linkedRecord = await client.query(
                    `SELECT id FROM ${table} WHERE id = $1 AND tenant_id = $2`,
                    [id, tenantId]
                );
                if (!linkedRecord.rowCount) {
                    await client.query('ROLLBACK');
                    const entity = table === 'trucks' ? 'Truck' : 'Work order';
                    return res.status(404).json({ error: `${entity} not found in this tenant.` });
                }
            }
            if (movement_type === 'ISSUE' && Number(item.quantity_on_hand) < qty) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: `Insufficient stock for ${item.item_name}. Available: ${item.quantity_on_hand}` });
            }

            const effectiveCost = unit_cost !== undefined && unit_cost !== '' ? Number(unit_cost) : Number(item.unit_cost);
            if (!Number.isFinite(effectiveCost) || effectiveCost < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Unit cost must be a valid non-negative amount.' });
            }
            const totalValue = Number((qty * effectiveCost).toFixed(2));
            const delta = movement_type === 'STOCK_IN' || movement_type === 'RETURN' ? qty : -qty;

            await client.query(
                `UPDATE inventory_items
                 SET qty_on_hand = qty_on_hand + $1,
                     unit_cost = CASE WHEN $2 = 'STOCK_IN' THEN $3 ELSE unit_cost END
                 WHERE id = $4 AND tenant_id = $5`,
                [delta, movement_type, effectiveCost, itemId, tenantId]
            );

            const movRes = await client.query(
                `INSERT INTO inventory_movements
                 (tenant_id, item_id, movement_type, quantity, unit_cost, total_value, department_source, work_order_id, truck_id, supplier_name, etims_invoice_no, old_core_returned, notes, recorded_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
                 RETURNING *`,
                [
                    tenantId,
                    itemId,
                    movement_type,
                    qty,
                    effectiveCost,
                    totalValue,
                    department_source,
                    workOrderId,
                    truckId,
                    supplier_name,
                    etims_invoice_no,
                    Boolean(old_core_returned),
                    notes,
                    req.user.id
                ]
            );

            if (movement_type === 'ISSUE' && workOrderId) {
                await client.query(
                    `UPDATE garage_work_orders
                     SET parts_cost = parts_cost + $1,
                         total_estimate = total_estimate + $1
                     WHERE id = $2 AND tenant_id = $3`,
                    [totalValue, workOrderId, tenantId]
                );
            }

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: `INVENTORY_${movement_type}`,
                entityType: 'inventory_movements',
                entityId: movRes.rows[0].id,
                reason: notes || `${movement_type} ${qty} x ${item.item_name}`,
                payload: {
                    item_id: itemId,
                    sku: item.sku,
                    movement_type,
                    quantity: qty,
                    total_value: totalValue,
                    work_order_id: workOrderId
                }
            });

            await client.query('COMMIT');
            res.status(201).json({ message: `${movement_type} recorded for ${item.item_name}.`, movement: movRes.rows[0] });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Failed to record stock movement.' });
        } finally {
            client.release();
        }
    }
);

router.patch(
    '/inventory/movements/:id/return-core',
    requireAnyDomainRole('Admin', 'Storekeeper'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const updated = await pool.query(
                `UPDATE inventory_movements
                 SET old_core_returned = TRUE
                 WHERE id = $1 AND tenant_id = $2
                 RETURNING *`,
                [req.params.id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Inventory movement not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'INVENTORY_OLD_CORE_RETURNED',
                entityType: 'inventory_movements',
                entityId: req.params.id,
                reason: 'Old core return confirmed',
                payload: { movement_id: req.params.id }
            });

            res.json({ message: 'Old core return confirmed.', movement: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to confirm old core return.' });
        }
    }
);

router.get(
    '/mileage/daily',
    requireAnyDomainRole('Admin', 'FleetManager', 'Dispatcher', 'Boss', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'PayrollOfficer', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const logDate = req.query.date || new Date().toISOString().slice(0, 10);
            const result = await pool.query(
                `SELECT t.id AS truck_id,
                        t.plate_number,
                        t.make,
                        t.model,
                        t.status AS truck_status,
                        m.id AS mileage_id,
                        m.log_date,
                        COALESCE(m.opening_km, prev.closing_km, 0) AS opening_km,
                        COALESCE(m.closing_km, prev.closing_km, 0) AS closing_km,
                        COALESCE(m.distance_km, 0) AS distance_km,
                        COALESCE(m.yard_status, CASE WHEN t.status = 'Active' THEN 'On Corridor' ELSE 'In Yard / Workshop' END) AS yard_status,
                        m.trip_id
                 FROM trucks t
                 LEFT JOIN daily_fleet_mileage m
                   ON m.truck_id = t.id AND m.tenant_id = t.tenant_id AND m.log_date = $2::date
                 LEFT JOIN LATERAL (
                     SELECT closing_km
                     FROM daily_fleet_mileage
                     WHERE truck_id = t.id AND tenant_id = t.tenant_id AND log_date < $2::date
                     ORDER BY log_date DESC
                     LIMIT 1
                 ) prev ON TRUE
                 WHERE t.tenant_id = $1
                 ORDER BY t.plate_number ASC`,
                [tenantId, logDate]
            );
            res.json({ date: logDate, rows: result.rows });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load daily fleet mileage sheet.' });
        }
    }
);

router.post(
    '/mileage/mass-release',
    requireAnyDomainRole('Admin', 'FleetManager', 'Dispatcher'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { log_date, entries = [] } = req.body || {};

            await client.query('BEGIN');

            for (const row of entries) {
                await client.query(
                    `INSERT INTO daily_fleet_mileage
                     (tenant_id, log_date, truck_id, opening_km, closing_km, trip_id, yard_status, recorded_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                     ON CONFLICT (tenant_id, log_date, truck_id) DO UPDATE SET
                        opening_km = EXCLUDED.opening_km,
                        closing_km = EXCLUDED.closing_km,
                        trip_id = EXCLUDED.trip_id,
                        yard_status = EXCLUDED.yard_status,
                        recorded_by = EXCLUDED.recorded_by`,
                    [tenantId, log_date, row.truck_id, Number(row.opening_km), Number(row.closing_km), row.trip_id || null, row.yard_status || 'On Corridor', req.user.id]
                );
            }

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'DAILY_MILEAGE_MASS_RELEASE',
                entityType: 'daily_fleet_mileage',
                entityId: log_date,
                reason: `Saved daily mass mileage for ${entries.length} trucks`,
                payload: { log_date, count: entries.length }
            });

            await client.query('COMMIT');
            res.status(201).json({ message: `Saved daily mass mileage for ${entries.length} trucks.` });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Failed to save daily mass mileage.' });
        } finally {
            client.release();
        }
    }
);

router.get(
    '/fuel/records',
    requireAnyDomainRole('Admin', 'FleetManager', 'Dispatcher', 'Boss', 'Accounts_Payable', 'Accounts_Receivable', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const result = await pool.query(
                `SELECT f.*, t.plate_number, tr.tracking_code
                 FROM fuel_reconciliations f
                 LEFT JOIN trucks t ON f.truck_id = t.id AND t.tenant_id = f.tenant_id
                 LEFT JOIN trips tr ON f.trip_id = tr.id AND tr.tenant_id = f.tenant_id
                 WHERE f.tenant_id = $1
                 ORDER BY f.fuel_date DESC, f.id DESC
                 LIMIT 100`,
                [tenantId]
            );
            res.json({ records: stripRestrictedFinanceFields(result.rows, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load fuel reconciliation ledger.' });
        }
    }
);

router.post(
    '/fuel/reconcile',
    requireAnyDomainRole('Admin', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                fuel_date,
                truck_id,
                trip_id = null,
                station_name,
                card_reference = '',
                etims_invoice_no = '',
                litres,
                price_per_litre,
                odometer_reading = 0,
                km_since_last_fill = 0
            } = req.body || {};

            const ltrs = Number(litres);
            const totalAmount = Number((ltrs * Number(price_per_litre)).toFixed(2));
            const kmSince = Number(km_since_last_fill || 0);
            const kmPerLitre = ltrs > 0 && kmSince > 0 ? Number((kmSince / ltrs).toFixed(2)) : 0;
            const benchmarkCheck = evaluateFuelReconciliation({
                distanceKm: kmSince,
                actualLitersTaken: ltrs
            });

            const flags = [];
            if (!trip_id) flags.push('No Active Trip Linked');
            if (!String(etims_invoice_no || '').trim()) flags.push('Missing eTIMS Invoice');
            if (benchmarkCheck.discrepancy_flagged) flags.push(benchmarkCheck.discrepancy_notes);

            const auditStatus = flags.length === 0 ? 'Verified' : 'Flagged';

            const inserted = await pool.query(
                `INSERT INTO fuel_reconciliations
                 (tenant_id, fuel_date, truck_id, trip_id, station_name, card_reference, etims_invoice_no, litres, price_per_litre, total_amount, odometer_reading, km_since_last_fill, km_per_litre, audit_status, flag_reason, verified_by, recorded_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
                 RETURNING *`,
                [
                    tenantId,
                    fuel_date,
                    truck_id,
                    trip_id || null,
                    station_name,
                    card_reference,
                    etims_invoice_no,
                    ltrs,
                    Number(price_per_litre),
                    totalAmount,
                    Number(odometer_reading || 0),
                    kmSince,
                    kmPerLitre,
                    auditStatus,
                    flags.join(' | '),
                    auditStatus === 'Verified' ? req.user.id : null,
                    req.user.id
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'FUEL_RECONCILIATION_RECORDED',
                entityType: 'fuel_reconciliations',
                entityId: inserted.rows[0].id,
                reason: flags.join(' | ') || 'Verified against trip & eTIMS',
                payload: { truck_id, trip_id: trip_id || null, total_amount: totalAmount, audit_status: auditStatus }
            });

            res.status(201).json({
                message: auditStatus === 'Verified' ? 'Fuel transaction verified against trip & eTIMS.' : `Fuel flagged: ${flags.join(', ')}`,
                record: inserted.rows[0]
            });
        } catch (err) {
            res.status(500).json({ error: 'Failed to reconcile fuel entry.' });
        }
    }
);

router.post('/petty-cash', async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const body = req.body || {};
    const {
        department_source = 'FLEET_TRANSPORT',
        truck_id = null,
        work_order_id = null,
        purpose,
        items_requested,
        purchase_items,
        amount_requested,
        payment_channel = 'Openfloat'
    } = body;
    const amount = Number(amount_requested);
    if (typeof purpose !== 'string' || !purpose.trim() || purpose.trim().length > 500) {
        return res.status(400).json({ error: 'Purpose is required and must be 500 characters or fewer.' });
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 9999999999) {
        return res.status(400).json({ error: 'Requested amount must be a positive valid amount.' });
    }

    let plannedItems = null;
    if (purchase_items !== undefined) {
        if (!Array.isArray(purchase_items) || purchase_items.length < 1 || purchase_items.length > 50) {
            return res.status(400).json({ error: 'Provide between 1 and 50 planned purchase items.' });
        }
        plannedItems = [];
        for (const [index, item] of purchase_items.entries()) {
            const name = typeof item?.item_name === 'string' ? item.item_name.trim() : '';
            const quantity = Number(item?.requested_quantity);
            const priceValue = item?.expected_unit_price;
            const expectedPrice = priceValue === '' || priceValue === null || priceValue === undefined
                ? null
                : Number(priceValue);
            if (!name || name.length > 140 || !Number.isFinite(quantity) || quantity <= 0 || quantity > 9999999999) {
                return res.status(400).json({ error: `Planned item ${index + 1} needs a name and a positive quantity.` });
            }
            if (expectedPrice !== null && (!Number.isFinite(expectedPrice) || expectedPrice < 0 || expectedPrice > 9999999999)) {
                return res.status(400).json({ error: `Planned item ${index + 1} has an invalid expected unit price.` });
            }
            plannedItems.push({ item_name: name, requested_quantity: quantity, expected_unit_price: expectedPrice });
        }
    } else if (typeof items_requested !== 'string' || !items_requested.trim() || items_requested.trim().length > 2000) {
        return res.status(400).json({ error: 'Items requested are required.' });
    }

    const itemSummary = plannedItems
        ? plannedItems.map((item) => `${item.item_name} × ${item.requested_quantity}`).join('; ')
        : items_requested.trim();
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const unclosed = await client.query(
            `SELECT COUNT(*)::int AS cnt
             FROM petty_cash_vouchers
             WHERE requested_by = $1 AND tenant_id = $2 AND status = 'Disbursed'`,
            [req.user.id, tenantId]
        );
        if (unclosed.rows[0].cnt > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'You have an unaccounted petty cash float. Submit your eTIMS receipt before requesting new cash.' });
        }

        const voucherNo = `PCV-${Date.now().toString().slice(-6)}`;
        const created = await client.query(
            `INSERT INTO petty_cash_vouchers
             (tenant_id, voucher_no, requested_by, department_source, truck_id, work_order_id, purpose, items_requested, amount_requested, payment_channel)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING *`,
            [tenantId, voucherNo, req.user.id, department_source, truck_id || null, work_order_id || null, purpose.trim(), itemSummary, amount, payment_channel]
        );
        if (plannedItems) {
            for (const item of plannedItems) {
                await client.query(
                    `INSERT INTO petty_cash_requested_items
                     (tenant_id, voucher_id, item_name, requested_quantity, expected_unit_price, created_by)
                     VALUES ($1, $2, $3, $4, $5, $6)`,
                    [tenantId, created.rows[0].id, item.item_name, item.requested_quantity, item.expected_unit_price, req.user.id]
                );
            }
        }

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'PETTY_CASH_REQUISITION_CREATED',
            entityType: 'petty_cash_vouchers',
            entityId: created.rows[0].id,
            reason: purpose.trim(),
            payload: { voucher_no: voucherNo, amount_requested: amount, department_source }
        });

        await client.query('COMMIT');
        res.status(201).json({ message: `Petty cash requisition ${voucherNo} submitted.`, voucher: created.rows[0] });
    } catch (err) {
        if (client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Failed to roll back petty cash request:', rollbackError);
            }
        }
        console.error('Failed to submit petty cash request:', err);
        res.status(500).json({ error: 'Failed to submit petty cash request.' });
    } finally {
        if (client) client.release();
    }
});

router.patch(
    '/petty-cash/:id/disburse',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Boss', 'Admin'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { amount_disbursed, bank_or_float_ref } = req.body || {};

            const updated = await pool.query(
                `UPDATE petty_cash_vouchers
                 SET amount_disbursed = $1, bank_or_float_ref = $2, status = 'Disbursed', approved_by = $3
                 WHERE id = $4 AND tenant_id = $5
                 RETURNING *`,
                [Number(amount_disbursed), bank_or_float_ref, req.user.id, req.params.id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Petty cash voucher not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PETTY_CASH_DISBURSED',
                entityType: 'petty_cash_vouchers',
                entityId: req.params.id,
                reason: `Disbursed ${updated.rows[0].voucher_no}`,
                payload: { amount_disbursed: Number(amount_disbursed), bank_or_float_ref }
            });

            res.json({ message: 'Petty cash disbursed and linked to payment reference.', voucher: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to disburse petty cash.' });
        }
    }
);

router.patch(
    '/petty-cash/:id/settle',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Boss', 'Admin'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { items_bought, actual_spent, change_returned = 0, etims_cu_invoice_no } = req.body || {};

            if (!etims_cu_invoice_no || !String(etims_cu_invoice_no).trim()) {
                return res.status(400).json({ error: 'Valid KRA eTIMS CU Invoice Number is mandatory to settle petty cash.' });
            }

            const normalizedEtims = String(etims_cu_invoice_no).trim().toUpperCase();
            const updated = await pool.query(
                `UPDATE petty_cash_vouchers
                 SET items_bought = $1,
                     actual_spent = $2,
                     change_returned = $3,
                     etims_cu_invoice_no = $4,
                     receipt_verified = TRUE,
                     status = 'Reconciled'
                 WHERE id = $5 AND tenant_id = $6
                 RETURNING *`,
                [items_bought, Number(actual_spent), Number(change_returned), normalizedEtims, req.params.id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Petty cash voucher not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PETTY_CASH_SETTLED',
                entityType: 'petty_cash_vouchers',
                entityId: req.params.id,
                reason: `Settled ${updated.rows[0].voucher_no} with eTIMS ${normalizedEtims}`,
                payload: {
                    actual_spent: Number(actual_spent),
                    change_returned: Number(change_returned),
                    etims_cu_invoice_no: normalizedEtims
                }
            });

            res.json({ message: 'Petty cash settled and verified against KRA eTIMS receipt.', voucher: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to settle petty cash voucher.' });
        }
    }
);

router.get(
    '/bank-ledger',
    requireAnyDomainRole('Admin', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'PayrollOfficer', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const result = await pool.query(
                `SELECT * FROM bank_ledger_entries
                 WHERE tenant_id = $1
                 ORDER BY entry_date DESC, id DESC
                 LIMIT 100`,
                [tenantId]
            );
            res.json({ entries: stripRestrictedFinanceFields(result.rows, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load bank ledger.' });
        }
    }
);

router.post(
    '/bank-ledger',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Boss', 'Admin'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                entry_date,
                account_name,
                bank_reference,
                entry_type,
                department_source = 'GENERAL',
                description,
                amount,
                currency = 'KES',
                etims_ref = '',
                reconciled = false
            } = req.body || {};

            if (!entry_date || !account_name || !bank_reference || !entry_type || !description) {
                return res.status(400).json({ error: 'entry_date, account_name, bank_reference, entry_type, and description are required.' });
            }

            const normalizedRef = String(bank_reference).trim().toUpperCase();
            const created = await pool.query(
                `INSERT INTO bank_ledger_entries
                 (tenant_id, entry_date, account_name, bank_reference, entry_type, department_source, description, amount, currency, etims_ref, reconciled, reconciled_by, recorded_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                 RETURNING *`,
                [
                    tenantId,
                    entry_date,
                    account_name,
                    normalizedRef,
                    entry_type,
                    department_source,
                    description,
                    Number(amount),
                    currency,
                    etims_ref,
                    Boolean(reconciled),
                    reconciled ? req.user.id : null,
                    req.user.id
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'BANK_LEDGER_ENTRY_CREATED',
                entityType: 'bank_ledger_entries',
                entityId: created.rows[0].id,
                reason: description,
                payload: { bank_reference: normalizedRef, entry_type, amount: Number(amount), currency }
            });

            res.status(201).json({ message: 'Bank ledger entry recorded.', entry: created.rows[0] });
        } catch (err) {
            if (err?.code === '23505') {
                return res.status(409).json({ error: 'This bank reference has already been recorded.' });
            }
            res.status(500).json({ error: 'Failed to record bank ledger entry.' });
        }
    }
);

module.exports = router;