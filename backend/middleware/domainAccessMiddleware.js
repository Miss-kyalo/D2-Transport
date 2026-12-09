const pool = require('../config/db');

function resolveTenantId(req) {
    if (req.user?.tenant_id) return req.user.tenant_id;
    const requestedTenantId = req.get?.('x-tenant-id') || req.headers?.['x-tenant-id'];
    if (typeof requestedTenantId === 'string' && requestedTenantId.trim()) {
        return requestedTenantId.trim();
    }
    return 'default_tenant';
}

function parseSecondaryRoles(raw) {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (_err) {
            return [];
        }
    }
    return [];
}

function getEffectiveRoles(user) {
    if (!user) return [];
    const roles = new Set();
    if (user.role) roles.add(user.role);
    for (const r of parseSecondaryRoles(user.secondary_roles)) {
        if (r) roles.add(r);
    }
    return Array.from(roles);
}

async function attachDomainContext(req, res, next) {
    try {
        const requestedTenantId = req.get?.('x-tenant-id') || req.headers?.['x-tenant-id'];
        if (req.user?.tenant_id && requestedTenantId && requestedTenantId.trim() !== req.user.tenant_id) {
            return res.status(403).json({ error: 'Tenant context does not match the authenticated account.' });
        }

        const tenantId = resolveTenantId(req);
        req.tenantId = tenantId;

        if (!req.user) {
            req.userRoles = [];
            req.isAuditor = false;
            req.activeDelegations = [];
            return next();
        }

        const roles = getEffectiveRoles(req.user);
        req.userRoles = roles;
        req.isAuditor = roles.includes('Auditor') || Boolean(req.user.is_read_only_auditor);

        const activeDelegations = await pool.query(
            `SELECT id, delegator_id, scope_type, max_amount_kes
             FROM ooo_delegations
             WHERE tenant_id = $1
               AND delegatee_id = $2
               AND is_active = TRUE
               AND NOW() BETWEEN starts_at AND ends_at`,
            [tenantId, req.user.id]
        );
        req.activeDelegations = activeDelegations.rows;
        next();
    } catch (err) {
        next(err);
    }
}

function enforceReadOnlyAuditor(req, res, next) {
    const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
    if (req.isAuditor && isWriteMethod) {
        return res.status(403).json({ error: 'Auditor accounts are strictly read-only.' });
    }
    next();
}

function requireAnyDomainRole(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required.' });
        }
        const roles = req.userRoles || getEffectiveRoles(req.user);
        if (roles.includes('Admin')) {
            return next();
        }
        const hasMatch = allowedRoles.some((role) => roles.includes(role));
        if (!hasMatch) {
            return res.status(403).json({ error: 'Insufficient role permissions for this resource.' });
        }
        next();
    };
}

function enforceGarageIsolatedLogin(req, res, next) {
    if (req.user?.garage_only_login) {
        const path = req.originalUrl || '';
        const allowed = path.startsWith('/api/garage') || path.startsWith('/api/auth');
        if (!allowed) {
            return res.status(403).json({ error: 'Garage team account is restricted to garage operations.' });
        }
    }
    next();
}

function stripRestrictedFinanceFields(payload, roles = []) {
    const hasFullFinance = roles.includes('Admin') || roles.includes('Accounts_Receivable');
    const hasPayrollAccess = roles.includes('Admin') || roles.includes('HR') || roles.includes('PayrollOfficer');
    const isFleetManager = roles.includes('FleetManager');
    const isDispatcher = roles.includes('Dispatcher');
    const isAp = roles.includes('Accounts_Payable');

    const sanitize = (item) => {
        if (!item || typeof item !== 'object') return item;
        if (Array.isArray(item)) return item.map(sanitize);

        const copy = { ...item };

        if (!hasFullFinance && (isDispatcher || isFleetManager || isAp)) {
            delete copy.revenue;
            delete copy.corridor_revenue;
            delete copy.monthly_sales;
            delete copy.profitability;
        }

        if (!hasFullFinance && (isFleetManager || isAp)) {
            delete copy.profit_margin;
            delete copy.margin;
        }

        if (!hasPayrollAccess && isAp) {
            delete copy.payroll;
            delete copy.payslips;
            delete copy.net_pay;
            delete copy.gross_pay;
            delete copy.statutory_deductions;
            delete copy.statutory_paid_kes;
            delete copy.statutory_remitted_kes;
            delete copy.paid_statutory_kes;
        }

        for (const key of Object.keys(copy)) {
            if (copy[key] && typeof copy[key] === 'object') {
                copy[key] = sanitize(copy[key]);
            }
        }

        return copy;
    };

    return sanitize(payload);
}

async function writeAuditLog(clientOrPool, {
    tenantId,
    actorId,
    actorRoles = [],
    action,
    entityType,
    entityId = null,
    reason = null,
    payload = {}
}) {
    await clientOrPool.query(
        `INSERT INTO immutable_audit_logs
         (tenant_id, actor_id, actor_roles, action, entity_type, entity_id, reason, payload)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8::jsonb)`,
        [
            tenantId || 'default_tenant',
            actorId || null,
            JSON.stringify(actorRoles),
            action,
            entityType,
            entityId ? String(entityId) : null,
            reason,
            JSON.stringify(payload)
        ]
    );
}

module.exports = {
    resolveTenantId,
    parseSecondaryRoles,
    getEffectiveRoles,
    attachDomainContext,
    enforceReadOnlyAuditor,
    requireAnyDomainRole,
    enforceGarageIsolatedLogin,
    stripRestrictedFinanceFields,
    writeAuditLog
};