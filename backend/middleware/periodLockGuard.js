const pool = require('../config/db');
const domainAccessMiddleware = require('./domainAccessMiddleware');

function resolveTenantId(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveActorRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

function normalizeMonth(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const trimmed = String(raw).trim();
    return trimmed.length >= 7 ? trimmed.slice(0, 7) : null;
}

function extractPeriodMonth(req) {
    const explicitMonth =
        req.body?.period_month ||
        req.query?.period_month ||
        req.body?.payroll_month;
    const normalizedExplicit = normalizeMonth(explicitMonth);
    if (normalizedExplicit) return normalizedExplicit;

    const date =
        req.body?.fuel_date ||
        req.body?.log_date ||
        req.body?.entry_date ||
        req.body?.payment_date ||
        req.body?.arrival_date ||
        req.body?.start_date;
    return normalizeMonth(date);
}

async function resolveFuelStatementPeriodMonth(req) {
    if (req.body?.period_month) {
        return extractPeriodMonth({ body: { period_month: req.body.period_month } });
    }
    if (req.body?.fuel_date) {
        return extractPeriodMonth({ body: { fuel_date: req.body.fuel_date } });
    }
    const tenantId = resolveTenantId(req);
    if (req.params?.id && tenantId) {
        const { rows } = await pool.query(
            `SELECT fuel_date FROM fuel_statements WHERE id = $1 AND tenant_id = $2`,
            [req.params.id, tenantId]
        );
        if (rows[0]?.fuel_date) {
            return extractPeriodMonth({ body: { fuel_date: rows[0].fuel_date } });
        }
    }
    return null;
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

            const tenantId = resolveTenantId(req);
            const persistedPeriodMonth = resolvePeriodMonth
                ? normalizeMonth(await resolvePeriodMonth(req))
                : null;
            const periodMonth = persistedPeriodMonth || extractPeriodMonth(req);
            if (!periodMonth) {
                return next();
            }

            const lockRes = await pool.query(
                `SELECT status, target_close_date, locked_at
                 FROM period_close_locks
                 WHERE tenant_id = $1 AND period_month = $2`,
                [tenantId, periodMonth]
            );

            if (lockRes.rows.length === 0 || lockRes.rows[0].status !== 'Locked') {
                return next();
            }

            const roles = resolveActorRoles(req);
            const isAdmin = roles.includes('Admin');
            const rawReason = req.body?.override_reason;
            const overrideReason = typeof rawReason === 'string' ? rawReason.trim() : '';

            if (allowAdminOverride && isAdmin && overrideReason.length >= 5) {
                await domainAccessMiddleware.writeAuditLog(pool, {
                    tenantId,
                    actorId: req.user?.id || null,
                    actorRoles: roles,
                    action: 'LOCKED_PERIOD_ADMIN_OVERRIDE',
                    entityType: 'period_close_locks',
                    entityId: periodMonth,
                    reason: overrideReason,
                    payload: {
                        period_month: periodMonth,
                        path: req.originalUrl,
                        method
                    }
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
    resolveFuelStatementPeriodMonth,
    blockLockedPeriodMutations
};