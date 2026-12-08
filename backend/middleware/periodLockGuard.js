const pool = require('../config/db');
const { writeAuditLog } = require('./domainAccessMiddleware');

function extractPeriodMonth(req) {
    const explicitMonth = req.body?.period_month || req.query?.period_month || req.body?.payroll_month;
    if (explicitMonth) return String(explicitMonth).slice(0, 7);

    const date = req.body?.fuel_date ||
        req.body?.log_date ||
        req.body?.entry_date ||
        req.body?.payment_date ||
        req.body?.arrival_date ||
        req.body?.start_date;
    return date ? String(date).slice(0, 7) : null;
}

function blockLockedPeriodMutations(options = {}) {
    const allowAdminOverride = Boolean(options.allowAdminOverride);
    const resolvePeriodMonth = options.resolvePeriodMonth;

    return async (req, res, next) => {
        try {
            const method = req.method.toUpperCase();
            if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
                return next();
            }

            const persistedPeriodMonth = resolvePeriodMonth ? await resolvePeriodMonth(req) : null;
            const periodMonth = persistedPeriodMonth || extractPeriodMonth(req);
            if (!periodMonth) {
                return next();
            }

            const lockRes = await pool.query(
                `SELECT status, target_close_date, locked_at
                 FROM period_close_locks
                 WHERE tenant_id = $1 AND period_month = $2`,
                [req.tenantId, periodMonth]
            );

            if (lockRes.rows.length === 0 || lockRes.rows[0].status !== 'Locked') {
                return next();
            }

            const isAdmin = Array.isArray(req.userRoles) && req.userRoles.includes('Admin');
            const overrideReason = req.body?.override_reason;

            if (allowAdminOverride && isAdmin && overrideReason && String(overrideReason).trim().length >= 5) {
                await writeAuditLog(pool, {
                    tenantId: req.tenantId,
                    actorId: req.user.id,
                    actorRoles: req.userRoles,
                    action: 'LOCKED_PERIOD_ADMIN_OVERRIDE',
                    entityType: 'period_close_locks',
                    entityId: periodMonth,
                    reason: String(overrideReason).trim(),
                    payload: { path: req.originalUrl, method }
                });
                return next();
            }

            return res.status(423).json({
                error: `Period ${periodMonth} is locked. Changes require an authorized override with a documented reason.`
            });
        } catch (err) {
            next(err);
        }
    };
}

module.exports = {
    extractPeriodMonth,
    blockLockedPeriodMutations
};