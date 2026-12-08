const express = require('express');
const pool = require('../config/db');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.get('/ar/overview', requireAnyDomainRole('Accounts_Receivable', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);

        const [invoicesRes, revenueRes, fleetRes] = await Promise.all([
            pool.query(
                `SELECT i.id, i.trip_id, t.tracking_code, i.client_id, u.company_name AS client_name,
                        i.amount_kes, i.status, i.issued_date, i.due_date, i.paid_at
                 FROM invoices i
                 LEFT JOIN trips t ON t.id = i.trip_id AND t.tenant_id = i.tenant_id
                 LEFT JOIN users u ON u.id = i.client_id AND u.tenant_id = i.tenant_id
                 WHERE i.tenant_id = $1
                 ORDER BY i.id DESC`,
                [tenantId]
            ),
            pool.query(
                `SELECT COALESCE(SUM(amount_kes), 0) AS corridor_revenue,
                        COALESCE(SUM(CASE WHEN status = 'Paid' THEN amount_kes ELSE 0 END), 0) AS paid_total,
                        COALESCE(SUM(CASE WHEN status != 'Paid' THEN amount_kes ELSE 0 END), 0) AS pending_total
                 FROM invoices
                 WHERE tenant_id = $1`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, plate_number, model, body_type, capacity_tons, health_status, status
                 FROM trucks
                 WHERE tenant_id = $1
                 ORDER BY plate_number ASC`,
                [tenantId]
            )
        ]);

        const payload = {
            domain: 'AccountsReceivable_TransportOnly',
            corridor_revenue: Number(revenueRes.rows[0]?.corridor_revenue || 0),
            paid_total_kes: Number(revenueRes.rows[0]?.paid_total || 0),
            pending_total_kes: Number(revenueRes.rows[0]?.pending_total || 0),
            invoices: invoicesRes.rows,
            active_fleet_read_only: fleetRes.rows
        };

        res.json(stripRestrictedFinanceFields(payload, actorRoles));
    } catch (err) {
        next(err);
    }
});

router.patch('/ar/invoices/:id/status', requireAnyDomainRole('Accounts_Receivable', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { id } = req.params;
        const { status, dispute_reason } = req.body || {};
        const allowedStatuses = ['Pending', 'Paid', 'Disputed'];

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({ error: "status must be 'Pending', 'Paid', or 'Disputed'." });
        }

        const updated = await pool.query(
            `UPDATE invoices
             SET status = $1,
                 paid_at = CASE WHEN $1 = 'Paid' THEN COALESCE(paid_at, NOW()) ELSE paid_at END
             WHERE id = $2 AND tenant_id = $3
             RETURNING *`,
            [status, id, tenantId]
        );

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Invoice not found.' });
        }

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'AR_INVOICE_STATUS_UPDATED',
            entityType: 'invoices',
            entityId: id,
            reason: dispute_reason || `Marked ${status}`,
            payload: { status }
        });

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.get('/audit/matched-invoices-payments', requireAnyDomainRole('Auditor', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);

        const rows = await pool.query(
            `SELECT i.id AS invoice_id,
                    i.trip_id,
                    t.tracking_code,
                    i.amount_kes AS invoice_amount_kes,
                    i.status AS invoice_status,
                    i.issued_date,
                    i.due_date,
                    i.paid_at,
                    CASE
                        WHEN i.status = 'Paid' AND i.paid_at IS NOT NULL THEN 'Matched'
                        WHEN i.status = 'Disputed' THEN 'Disputed'
                        ELSE 'PendingPayment'
                    END AS payment_match_status
             FROM invoices i
             LEFT JOIN trips t ON t.id = i.trip_id AND t.tenant_id = i.tenant_id
             WHERE i.tenant_id = $1
             ORDER BY i.id DESC`,
            [tenantId]
        );
        res.json({ read_only: true, records: rows.rows });
    } catch (err) {
        next(err);
    }
});

router.get('/audit/summary', requireAnyDomainRole('Auditor', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const periodMonth = req.query.period_month || new Date().toISOString().slice(0, 7);

        if (typeof periodMonth !== 'string' || !/^\d{4}-\d{2}$/.test(periodMonth)) {
            return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
        }

        const [fuelExceptions, heldVouchers, statutoryChecks, auditTrail] = await Promise.all([
            pool.query(
                `SELECT id, trip_id, lpo_number, distance_km, benchmark_l_per_km,
                        expected_liters, actual_liters_taken, total_lpo_cost,
                        invoice_amount_kes, discrepancy_notes
                 FROM fuel_lpos
                 WHERE tenant_id = $1 AND discrepancy_flagged = TRUE
                 ORDER BY id DESC`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, voucher_number, driver_id, trip_days, ap_adjusted_days,
                        daily_rate_kes, over_2000_flag, total_amount_kes, release_status,
                        dispatched_signed_at, receiver_signed_at, ap_signed_at
                 FROM mileage_petty_cash_vouchers
                 WHERE tenant_id = $1 AND release_status != 'Released'
                 ORDER BY id DESC`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, period_month, statutory_type, amount_kes, payment_date,
                        payment_narrative, receipt_file_url, period_date_matches,
                        narrative_matches, verified_at
                 FROM statutory_remittances
                 WHERE tenant_id = $1 AND period_month = $2
                 ORDER BY id DESC`,
                [tenantId, periodMonth]
            ),
            pool.query(
                `SELECT id, actor_id, actor_roles, action, entity_type, entity_id, reason, created_at
                 FROM immutable_audit_logs
                 WHERE tenant_id = $1
                 ORDER BY id DESC
                 LIMIT 200`,
                [tenantId]
            )
        ]);

        res.json({
            read_only: true,
            period_month: periodMonth,
            fuel_discrepancies: fuelExceptions.rows,
            held_mileage_vouchers: heldVouchers.rows,
            statutory_remittances: statutoryChecks.rows,
            immutable_audit_trail: auditTrail.rows
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;