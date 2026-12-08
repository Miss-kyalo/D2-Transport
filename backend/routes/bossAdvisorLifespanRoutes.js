const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');
const { comparePurchaseItems, loadPurchaseLines } = require('../utils/pettyCashPurchaseAudit');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.get(
    '/petty-cash-purchase-comparison',
    requireAnyDomainRole('Admin', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const result = await pool.query(
                `SELECT v.*, u.name AS requester_name
                 FROM petty_cash_vouchers v
                 LEFT JOIN users u ON v.requested_by = u.id AND u.tenant_id = v.tenant_id
                 WHERE v.tenant_id = $1 AND v.status = 'Reconciled'
                 ORDER BY v.created_at DESC, v.id DESC
                 LIMIT 200`,
                [tenantId]
            );
            const purchaseLines = await loadPurchaseLines(pool, result.rows.map((voucher) => voucher.id));
            const records = result.rows.map((voucher) => {
                const lines = purchaseLines.get(Number(voucher.id)) || { requested: [], actual: [] };
                return {
                    ...voucher,
                    requested_purchase_items: lines.requested,
                    actual_purchase_items: lines.actual,
                    purchase_discrepancies: comparePurchaseItems(lines.requested, lines.actual)
                };
            });
            return res.json({
                records: stripRestrictedFinanceFields(records, actorRoles),
                limit: 200
            });
        } catch (error) {
            console.error('Failed to load petty cash purchase comparisons:', error);
            return res.status(500).json({ error: 'Failed to load petty cash purchase comparisons.' });
        }
    }
);

// 1. BOSS PURCHASE APPROVAL QUEUE
router.get(
    '/purchase-approvals',
    requireAnyDomainRole('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'GarageLead', 'Storekeeper', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const status = req.query.status || 'ALL';
            const params = [tenantId];
            const where = status !== 'ALL'
                ? (params.push(status), `WHERE r.tenant_id = $1 AND r.status = $2`)
                : `WHERE r.tenant_id = $1`;

            const result = await pool.query(
                `SELECT r.*, u.name AS requester_name, rev.name AS reviewer_name
                 FROM purchase_approval_requests r
                 LEFT JOIN users u ON r.requested_by = u.id AND u.tenant_id = r.tenant_id
                 LEFT JOIN users rev ON r.reviewed_by = rev.id AND rev.tenant_id = r.tenant_id
                 ${where}
                 ORDER BY CASE r.status WHEN 'Pending' THEN 0 ELSE 1 END, r.created_at DESC`,
                params
            );
            res.json({ requests: stripRestrictedFinanceFields(result.rows, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load purchase approval requests.' });
        }
    }
);

router.post(
    '/purchase-approvals',
    requireAnyDomainRole('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'GarageLead', 'Storekeeper', 'Dispatcher'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                item_id = null,
                item_name,
                category = 'Spares & Consumables',
                department_source = 'GARAGE',
                supplier_name,
                quantity,
                unit_price,
                currency = 'KES',
                reason_needed
            } = req.body || {};

            const qty = Number(quantity);
            const price = Number(unit_price);
            if (!item_name || !supplier_name || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0 || !reason_needed) {
                return res.status(400).json({ error: 'Item name, supplier, quantity, and reason are required.' });
            }

            const reqNo = `REQ-${Date.now().toString().slice(-6)}`;
            const total = Number((qty * price).toFixed(2));

            const created = await pool.query(
                `INSERT INTO purchase_approval_requests
                 (tenant_id, request_no, item_id, item_name, category, department_source, supplier_name, quantity, unit_price, total_amount, currency, reason_needed, requested_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                 RETURNING *`,
                [
                    tenantId,
                    reqNo,
                    item_id || null,
                    item_name.trim(),
                    category,
                    department_source,
                    supplier_name.trim(),
                    qty,
                    price,
                    total,
                    currency,
                    reason_needed.trim(),
                    req.user.id
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PURCHASE_APPROVAL_REQUEST_CREATED',
                entityType: 'purchase_approval_requests',
                entityId: created.rows[0].id,
                reason: reason_needed.trim(),
                payload: { request_no: reqNo, item_name: item_name.trim(), total_amount: total, currency }
            });

            res.status(201).json({ message: `Purchase request ${reqNo} sent for Boss approval.`, request: created.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to submit purchase request.' });
        }
    }
);

router.patch(
    '/purchase-approvals/:id/decision',
    requireAnyDomainRole('Admin', 'Boss'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { decision, review_notes = '' } = req.body || {};

            if (!['Approved', 'Rejected'].includes(decision)) {
                return res.status(400).json({ error: 'Decision must be Approved or Rejected.' });
            }

            const updated = await pool.query(
                `UPDATE purchase_approval_requests
                 SET status = $1,
                     review_notes = $2,
                     reviewed_by = $3,
                     reviewed_at = CURRENT_TIMESTAMP
                 WHERE id = $4 AND tenant_id = $5
                 RETURNING *`,
                [decision, review_notes, req.user.id, req.params.id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Request not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PURCHASE_APPROVAL_DECISION_RECORDED',
                entityType: 'purchase_approval_requests',
                entityId: req.params.id,
                reason: review_notes || `Marked ${decision}`,
                payload: { decision, request_no: updated.rows[0].request_no }
            });

            res.json({ message: `Purchase request ${updated.rows[0].request_no} marked ${decision}.`, request: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to record approval decision.' });
        }
    }
);

// 2. STORE PRICE + DURABILITY COMPARISON & AUTO-ADVISOR
router.post(
    '/store-performance',
    requireAnyDomainRole('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'GarageLead', 'Storekeeper'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                display_item_name,
                store_name,
                category = 'Spares & Consumables',
                unit_price,
                currency = 'KES',
                etims_ref = '',
                recorded_date,
                observed_lifespan_days = null,
                observed_lifespan_km = null,
                failure_or_quality_notes = ''
            } = req.body || {};

            const norm = String(display_item_name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
            if (!norm || !store_name) {
                return res.status(400).json({ error: 'Item name and store name are required.' });
            }

            const created = await pool.query(
                `INSERT INTO store_item_performance
                 (tenant_id, normalized_item, display_item_name, store_name, category, unit_price, currency, etims_ref, recorded_date, observed_lifespan_days, observed_lifespan_km, failure_or_quality_notes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                 RETURNING *`,
                [
                    tenantId,
                    norm,
                    display_item_name.trim(),
                    store_name.trim(),
                    category,
                    Number(unit_price || 0),
                    currency,
                    etims_ref,
                    recorded_date || new Date().toISOString().slice(0, 10),
                    observed_lifespan_days !== '' && observed_lifespan_days !== null ? Number(observed_lifespan_days) : null,
                    observed_lifespan_km !== '' && observed_lifespan_km !== null ? Number(observed_lifespan_km) : null,
                    failure_or_quality_notes
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'STORE_PERFORMANCE_RECORDED',
                entityType: 'store_item_performance',
                entityId: created.rows[0].id,
                reason: failure_or_quality_notes || 'Recorded store price and durability log',
                payload: { normalized_item: norm, store_name: store_name.trim(), unit_price: Number(unit_price || 0) }
            });

            res.status(201).json({ message: 'Store price & durability log saved.', record: created.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to save store performance record.' });
        }
    }
);

router.get(
    '/store-advisor',
    requireAnyDomainRole('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'GarageLead', 'Storekeeper', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const rowsRes = await pool.query(
                `SELECT normalized_item,
                        MAX(display_item_name) AS item_name,
                        MAX(category) AS category,
                        store_name,
                        MAX(currency) AS currency,
                        COUNT(*)::int AS purchases_count,
                        ROUND(AVG(unit_price), 2)::numeric(12,2) AS avg_price,
                        MIN(unit_price)::numeric(12,2) AS min_price,
                        ROUND(AVG(NULLIF(observed_lifespan_days, 0)), 1) AS avg_days,
                        ROUND(AVG(NULLIF(observed_lifespan_km, 0)), 1) AS avg_km
                 FROM store_item_performance
                 WHERE tenant_id = $1
                 GROUP BY normalized_item, store_name
                 ORDER BY normalized_item ASC, avg_price ASC`,
                [tenantId]
            );

            const grouped = {};
            for (const r of rowsRes.rows) {
                if (!grouped[r.normalized_item]) {
                    grouped[r.normalized_item] = {
                        item_name: r.item_name,
                        category: r.category,
                        currency: r.currency,
                        stores: []
                    };
                }
                const avgPrice = Number(r.avg_price || 0);
                const avgDays = r.avg_days ? Number(r.avg_days) : null;
                const avgKm = r.avg_km ? Number(r.avg_km) : null;

                const costPerDay = avgDays && avgDays > 0 ? Number((avgPrice / avgDays).toFixed(2)) : null;
                const costPer1000Km = avgKm && avgKm > 0 ? Number(((avgPrice / avgKm) * 1000).toFixed(2)) : null;

                const effectiveDurability = avgKm && avgKm > 0 ? avgKm / 1000 : avgDays && avgDays > 0 ? avgDays : 1;
                const valueScore = Number((avgPrice / effectiveDurability).toFixed(2));

                grouped[r.normalized_item].stores.push({
                    store_name: r.store_name,
                    purchases_count: r.purchases_count,
                    avg_price: avgPrice,
                    min_price: Number(r.min_price || avgPrice),
                    avg_days: avgDays,
                    avg_km: avgKm,
                    cost_per_day: costPerDay,
                    cost_per_1000_km: costPer1000Km,
                    value_score: valueScore
                });
            }

            const comparisons = Object.values(grouped).map((item) => {
                const sorted = [...item.stores].sort((a, b) => a.value_score - b.value_score);
                const cheapest = [...item.stores].sort((a, b) => a.avg_price - b.avg_price)[0];
                const mostDurable = [...item.stores].sort((a, b) => (b.avg_km || b.avg_days || 0) - (a.avg_km || a.avg_days || 0))[0];
                const bestOverall = sorted[0];

                let recommendation = `Buy from ${bestOverall.store_name} (${item.currency} ${bestOverall.avg_price.toLocaleString()} avg).`;
                if (cheapest && mostDurable && cheapest.store_name !== mostDurable.store_name) {
                    recommendation = `Cheapest price is ${cheapest.store_name} (${item.currency} ${cheapest.avg_price.toLocaleString()}), but ${mostDurable.store_name} lasts longer (${mostDurable.avg_km ? `${mostDurable.avg_km.toLocaleString()} km` : `${mostDurable.avg_days} days`}). Best durability-to-price pick: ${bestOverall.store_name}.`;
                }

                return {
                    ...item,
                    best_store: bestOverall?.store_name || null,
                    cheapest_store: cheapest?.store_name || null,
                    most_durable_store: mostDurable?.store_name || null,
                    recommendation,
                    stores: sorted
                };
            });

            res.json({ comparisons: stripRestrictedFinanceFields(comparisons, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to generate store price & durability advice.' });
        }
    }
);

// 3. TRUCK & TRAILER PART LIFESPAN, FAULT & CHANGE REASON LEDGER
router.get(
    '/vehicle-lifespan',
    requireAnyDomainRole('Admin', 'Boss', 'FleetManager', 'GarageLead', 'Mechanic', 'Storekeeper', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const vehicleId = req.query.vehicle_id || '';
            const params = [tenantId];
            const where = vehicleId
                ? (params.push(vehicleId), `WHERE l.tenant_id = $1 AND l.vehicle_id = $2`)
                : `WHERE l.tenant_id = $1`;

            const result = await pool.query(
                `SELECT l.*, v.plate_number, v.unit_type, v.make, v.model
                 FROM vehicle_part_lifespan_log l
                 JOIN vehicles v ON l.vehicle_id = v.id AND v.tenant_id = l.tenant_id
                 ${where}
                 ORDER BY l.fitted_date DESC, l.id DESC
                 LIMIT 150`,
                params
            );
            res.json({ records: stripRestrictedFinanceFields(result.rows, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Failed to load vehicle part lifespan logs.' });
        }
    }
);

router.post(
    '/vehicle-lifespan',
    requireAnyDomainRole('Admin', 'Boss', 'FleetManager', 'GarageLead', 'Mechanic', 'Storekeeper'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                vehicle_id,
                vehicle_role = 'TRACTOR',
                job_card_id = null,
                part_name,
                sku_or_part_no = '',
                store_or_brand = '',
                fitted_date,
                fitted_odometer_km = 0,
                replaced_date = null,
                replaced_odometer_km = null,
                reason_for_fault,
                reason_for_change
            } = req.body || {};

            if (!vehicle_id || !part_name || !reason_for_fault || !reason_for_change) {
                return res.status(400).json({ error: 'Vehicle, part changed, reason for fault, and reason for change are required.' });
            }

            const vehicleCheck = await pool.query(
                `SELECT id FROM vehicles WHERE id = $1 AND tenant_id = $2`,
                [vehicle_id, tenantId]
            );
            if (!vehicleCheck.rows.length) {
                return res.status(404).json({ error: 'Vehicle not found for this tenant.' });
            }

            const fitDate = fitted_date || new Date().toISOString().slice(0, 10);
            const fitKm = Number(fitted_odometer_km || 0);
            const repKm = replaced_odometer_km !== '' && replaced_odometer_km !== null ? Number(replaced_odometer_km) : null;

            let serviceDays = null;
            if (replaced_date) {
                const diffMs = new Date(replaced_date) - new Date(fitDate);
                serviceDays = Math.max(0, Math.round(diffMs / 86400000));
            }
            const serviceKm = repKm !== null ? Math.max(0, Number((repKm - fitKm).toFixed(1))) : null;
            const status = replaced_date || repKm !== null ? 'Replaced' : 'Active';

            const created = await pool.query(
                `INSERT INTO vehicle_part_lifespan_log
                 (tenant_id, vehicle_id, vehicle_role, job_card_id, part_name, sku_or_part_no, store_or_brand,
                  fitted_date, fitted_odometer_km, replaced_date, replaced_odometer_km,
                  service_days, service_km, reason_for_fault, reason_for_change, status, recorded_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
                 RETURNING *`,
                [
                    tenantId,
                    vehicle_id,
                    vehicle_role,
                    job_card_id || null,
                    part_name.trim(),
                    sku_or_part_no,
                    store_or_brand,
                    fitDate,
                    fitKm,
                    replaced_date || null,
                    repKm,
                    serviceDays,
                    serviceKm,
                    reason_for_fault.trim(),
                    reason_for_change.trim(),
                    status,
                    req.user.id
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'VEHICLE_LIFESPAN_RECORDED',
                entityType: 'vehicle_part_lifespan_log',
                entityId: created.rows[0].id,
                reason: reason_for_change.trim(),
                payload: { vehicle_id, part_name: part_name.trim(), status, service_km: serviceKm, service_days: serviceDays }
            });

            res.status(201).json({ message: 'Vehicle part lifespan & fault/change record saved.', record: created.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to save vehicle part lifespan record.' });
        }
    }
);

module.exports = router;