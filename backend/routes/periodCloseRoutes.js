const express = require('express');
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

function isValidPeriodMonth(value) {
    return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function isValidIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function computeDefaultCloseDate(periodMonth) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(periodMonth || ''));
    if (!match) return new Date().toISOString().slice(0, 10);
    const year = Number(match[1]);
    const monthIndex = Number(match[2]) - 1;
    const closeDate = new Date(Date.UTC(year, monthIndex + 1, 5));
    return closeDate.toISOString().slice(0, 10);
}

router.get(
    '/period-close',
    requireAnyDomainRole('Admin', 'Boss', 'Accounts_Receivable', 'Accounts_Payable', 'HR', 'PayrollOfficer', 'PayrollAccountant', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const periodMonth = req.query.period_month || new Date().toISOString().slice(0, 7);

            if (!isValidPeriodMonth(periodMonth)) {
                return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
            }

            const existing = await pool.query(
                `SELECT * FROM period_close_locks WHERE tenant_id = $1 AND period_month = $2`,
                [tenantId, periodMonth]
            );

            if (existing.rows.length > 0) {
                return res.json(existing.rows[0]);
            }

            res.json({
                tenant_id: tenantId,
                period_month: periodMonth,
                target_close_date: computeDefaultCloseDate(periodMonth),
                status: 'Open'
            });
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/period-close/lock',
    requireAnyDomainRole('Admin', 'Boss'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { period_month, target_close_date, reason } = req.body || {};

            if (!isValidPeriodMonth(period_month)) {
                return res.status(400).json({ error: 'period_month (YYYY-MM) is required.' });
            }

            if (target_close_date !== undefined && target_close_date !== null && target_close_date !== '' && !isValidIsoDate(target_close_date)) {
                return res.status(400).json({ error: 'target_close_date must be in YYYY-MM-DD format.' });
            }

            const targetDate = target_close_date || computeDefaultCloseDate(period_month);
            const lockReason = typeof reason === 'string' && reason.trim()
                ? reason.trim()
                : `Period ${period_month} locked`;

            const upserted = await pool.query(
                `INSERT INTO period_close_locks
                 (tenant_id, period_month, target_close_date, status, locked_by, locked_at)
                 VALUES ($1, $2, $3, 'Locked', $4, NOW())
                 ON CONFLICT (tenant_id, period_month)
                 DO UPDATE SET
                    target_close_date = EXCLUDED.target_close_date,
                    status = 'Locked',
                    locked_by = EXCLUDED.locked_by,
                    locked_at = NOW()
                 RETURNING *`,
                [tenantId, period_month, targetDate, req.user.id]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PERIOD_CLOSE_LOCKED',
                entityType: 'period_close_locks',
                entityId: period_month,
                reason: lockReason,
                payload: { period_month, target_close_date: targetDate }
            });

            res.json(upserted.rows[0]);
        } catch (err) {
            next(err);
        }
    }
);

module.exports = router;