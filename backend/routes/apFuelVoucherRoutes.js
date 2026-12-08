const express = require('express');
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');
const { evaluateFuelReconciliation, evaluateMileageVoucher } = require('../utils/fuelAndVoucherRules');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.get('/ap/fuel-lpos', requireAnyDomainRole('Accounts_Payable', 'Dispatcher', 'Auditor', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const { flagged_only } = req.query;

        const params = [tenantId];
        let sql = `SELECT * FROM fuel_lpos WHERE tenant_id = $1`;
        if (String(flagged_only) === 'true') {
            sql += ` AND discrepancy_flagged = TRUE`;
        }
        sql += ` ORDER BY created_at DESC`;

        const result = await pool.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        next(err);
    }
});

router.post('/ap/fuel-lpos/:id/reconcile', requireAnyDomainRole('Accounts_Payable', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { id } = req.params;
        const { actual_liters_taken, invoice_amount_kes, distance_km } = req.body;

        const existingRes = await pool.query(
            `SELECT * FROM fuel_lpos WHERE id = $1 AND tenant_id = $2`,
            [id, tenantId]
        );
        if (existingRes.rows.length === 0) {
            return res.status(404).json({ error: 'Fuel LPO not found.' });
        }

        const lpo = existingRes.rows[0];
        const dist = distance_km !== undefined ? Number(distance_km) : Number(lpo.distance_km);
        const check = evaluateFuelReconciliation({
            distanceKm: dist,
            lpoLiters: lpo.expected_liters,
            actualLitersTaken: actual_liters_taken,
            invoiceAmountKes: invoice_amount_kes,
            lpoTotalCostKes: lpo.total_lpo_cost,
            benchmarkRate: Number(lpo.benchmark_l_per_km || 0.78)
        });

        const updated = await pool.query(
            `UPDATE fuel_lpos
             SET distance_km = $1,
                 expected_liters = $2,
                 actual_liters_taken = $3,
                 invoice_amount_kes = $4,
                 discrepancy_flagged = $5,
                 discrepancy_notes = $6
             WHERE id = $7 AND tenant_id = $8
             RETURNING *`,
            [
                dist,
                check.expected_liters,
                check.actual_liters_taken,
                invoice_amount_kes !== undefined ? Number(invoice_amount_kes) : lpo.invoice_amount_kes,
                check.discrepancy_flagged,
                check.discrepancy_notes,
                id,
                tenantId
            ]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'AP_FUEL_LPO_RECONCILED',
            entityType: 'fuel_lpos',
            entityId: id,
            reason: check.discrepancy_flagged ? check.discrepancy_notes : 'Matched within 0.78 L/km benchmark',
            payload: check
        });

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.get('/ap/mileage-vouchers', requireAnyDomainRole('Accounts_Payable', 'Dispatcher', 'Auditor', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT * FROM mileage_petty_cash_vouchers WHERE tenant_id = $1 ORDER BY created_at DESC`,
            [tenantId]
        );
        res.json(result.rows);
    } catch (err) {
        next(err);
    }
});

router.post('/ap/mileage-vouchers', requireAnyDomainRole('Accounts_Payable', 'Dispatcher', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const {
            voucher_number,
            trip_id,
            driver_id,
            route_origin,
            route_destination,
            arrival_date,
            offload_date,
            ap_adjusted_days,
            daily_rate_kes,
            is_mass_release
        } = req.body;

        if (!voucher_number || !driver_id || !route_origin || !route_destination || !arrival_date || !offload_date) {
            return res.status(400).json({ error: 'Missing required mileage voucher fields.' });
        }

        const evalVoucher = evaluateMileageVoucher({
            arrivalDate: arrival_date,
            offloadDate: offload_date,
            apAdjustedDays,
            dailyRateKes: daily_rate_kes || 2000,
            isMassRelease: Boolean(is_mass_release)
        });

        const inserted = await pool.query(
            `INSERT INTO mileage_petty_cash_vouchers
             (tenant_id, voucher_number, trip_id, driver_id, route_origin, route_destination,
              arrival_date, offload_date, trip_days, ap_adjusted_days, daily_rate_kes,
              total_amount_kes, is_mass_release, release_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             RETURNING *`,
            [
                tenantId,
                voucher_number,
                trip_id || null,
                driver_id,
                route_origin,
                route_destination,
                arrival_date,
                offload_date,
                evalVoucher.trip_days,
                ap_adjusted_days !== undefined ? Number(ap_adjusted_days) : null,
                evalVoucher.daily_rate_kes,
                evalVoucher.total_amount_kes,
                Boolean(is_mass_release),
                evalVoucher.release_status
            ]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'MILEAGE_VOUCHER_CREATED',
            entityType: 'mileage_petty_cash_vouchers',
            entityId: inserted.rows[0].id,
            reason: evalVoucher.notice || `release_status=${evalVoucher.release_status}`,
            payload: { voucher_number, trip_id: trip_id || null, total_amount_kes: evalVoucher.total_amount_kes }
        });

        res.status(201).json({
            notice: evalVoucher.notice,
            over_2000_per_day_flag: evalVoucher.over_2000_flag,
            voucher: inserted.rows[0]
        });
    } catch (err) {
        next(err);
    }
});

router.patch('/ap/mileage-vouchers/:id/sign-or-adjust', requireAnyDomainRole('Accounts_Payable', 'Dispatcher', 'Driver', 'Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { id } = req.params;
        const {
            sign_as,
            ap_adjusted_days,
            daily_rate_kes,
            is_mass_release
        } = req.body;

        const vRes = await pool.query(
            `SELECT * FROM mileage_petty_cash_vouchers WHERE id = $1 AND tenant_id = $2`,
            [id, tenantId]
        );
        if (vRes.rows.length === 0) {
            return res.status(404).json({ error: 'Mileage voucher not found.' });
        }

        const v = vRes.rows[0];
        let dispatchedById = v.dispatched_by_id;
        let dispatchedSignedAt = v.dispatched_signed_at;
        let receiverSignedAt = v.receiver_signed_at;
        let apReconcilerId = v.ap_reconciler_id;
        let apSignedAt = v.ap_signed_at;

        if (sign_as === 'dispatcher') {
            dispatchedById = req.user.id;
            dispatchedSignedAt = new Date();
        } else if (sign_as === 'receiver') {
            receiverSignedAt = new Date();
        } else if (sign_as === 'ap_reconciling') {
            apReconcilerId = req.user.id;
            apSignedAt = new Date();
        }

        const adjDays = ap_adjusted_days !== undefined ? Number(ap_adjusted_days) : v.ap_adjusted_days;
        const rate = daily_rate_kes !== undefined ? Number(daily_rate_kes) : Number(v.daily_rate_kes);
        const massFlag = is_mass_release !== undefined ? Boolean(is_mass_release) : Boolean(v.is_mass_release);

        const evalVoucher = evaluateMileageVoucher({
            arrivalDate: v.arrival_date,
            offloadDate: v.offload_date,
            apAdjustedDays: adjDays,
            dailyRateKes: rate,
            dispatchedSignedAt,
            receiverSignedAt,
            apSignedAt,
            isMassRelease: massFlag
        });

        const updated = await pool.query(
            `UPDATE mileage_petty_cash_vouchers
             SET dispatched_by_id = $1,
                 dispatched_signed_at = $2,
                 receiver_signed_at = $3,
                 ap_reconciler_id = $4,
                 ap_signed_at = $5,
                 ap_adjusted_days = $6,
                 daily_rate_kes = $7,
                 total_amount_kes = $8,
                 is_mass_release = $9,
                 release_status = $10
             WHERE id = $11 AND tenant_id = $12
             RETURNING *`,
            [
                dispatchedById,
                dispatchedSignedAt,
                receiverSignedAt,
                apReconcilerId,
                apSignedAt,
                adjDays,
                rate,
                evalVoucher.total_amount_kes,
                massFlag,
                evalVoucher.release_status,
                id,
                tenantId
            ]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'MILEAGE_VOUCHER_UPDATED',
            entityType: 'mileage_petty_cash_vouchers',
            entityId: id,
            reason: `sign_as=${sign_as || 'none'}; release_status=${evalVoucher.release_status}`,
            payload: evalVoucher
        });

        res.json({
            notice: evalVoucher.notice,
            over_2000_per_day_flag: evalVoucher.over_2000_flag,
            voucher: updated.rows[0]
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;