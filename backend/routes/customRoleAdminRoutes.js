const express = require('express');
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.get('/roles', requireAnyDomainRole('Admin', 'HR'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const rows = await pool.query(
            `SELECT id, tenant_id, role_name, base_role, permissions, created_at
             FROM custom_roles
             WHERE tenant_id = $1
             ORDER BY role_name ASC`,
            [tenantId]
        );
        res.json({ roles: rows.rows });
    } catch (err) {
        next(err);
    }
});

router.post('/roles', requireAnyDomainRole('Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { role_name, base_role, permissions = [] } = req.body || {};

        if (!role_name || !base_role) {
            return res.status(400).json({ error: 'role_name and base_role are required.' });
        }

        const upserted = await pool.query(
            `INSERT INTO custom_roles (tenant_id, role_name, base_role, permissions)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (tenant_id, role_name)
             DO UPDATE SET base_role = EXCLUDED.base_role, permissions = EXCLUDED.permissions
             RETURNING *`,
            [tenantId, role_name, base_role, JSON.stringify(Array.isArray(permissions) ? permissions : [])]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'CUSTOM_ROLE_UPSERTED',
            entityType: 'custom_roles',
            entityId: upserted.rows[0].id,
            reason: `Configured custom role ${role_name}`,
            payload: { role_name, base_role, permissions }
        });

        res.status(201).json(upserted.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.patch('/users/:userId/roles', requireAnyDomainRole('Admin'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { userId } = req.params;
        const { role, secondary_roles, is_read_only_auditor, garage_only_login } = req.body || {};

        const fields = [];
        const params = [];
        let idx = 1;

        if (role !== undefined) {
            fields.push(`role = $${idx++}`);
            params.push(role);
        }
        if (secondary_roles !== undefined) {
            fields.push(`secondary_roles = $${idx++}::jsonb`);
            params.push(JSON.stringify(Array.isArray(secondary_roles) ? secondary_roles : []));
        }
        if (is_read_only_auditor !== undefined) {
            fields.push(`is_read_only_auditor = $${idx++}`);
            params.push(Boolean(is_read_only_auditor));
        }
        if (garage_only_login !== undefined) {
            fields.push(`garage_only_login = $${idx++}`);
            params.push(Boolean(garage_only_login));
        }

        if (fields.length === 0) {
            return res.status(400).json({ error: 'No role attributes provided to update.' });
        }

        params.push(userId, tenantId);
        const updated = await pool.query(
            `UPDATE users
             SET ${fields.join(', ')}
             WHERE id = $${idx++} AND tenant_id = $${idx++}
             RETURNING id, username, role, secondary_roles, is_read_only_auditor, garage_only_login, tenant_id`,
            params
        );

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'User not found in tenant.' });
        }

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'USER_ROLES_UPDATED',
            entityType: 'users',
            entityId: userId,
            reason: 'Updated multi-role assignment / access flags',
            payload: req.body || {}
        });

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.post('/ooo-delegations', requireAnyDomainRole('Admin', 'HR', 'Accounts_Receivable', 'Accounts_Payable', 'FleetManager', 'Dispatcher'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { delegatee_id, scope_type, max_amount_kes = 0, starts_at, ends_at } = req.body || {};

        if (!delegatee_id || !scope_type || !starts_at || !ends_at) {
            return res.status(400).json({ error: 'delegatee_id, scope_type, starts_at, and ends_at are required.' });
        }

        const delegateeRes = await pool.query(
            `SELECT id FROM users WHERE id = $1 AND tenant_id = $2`,
            [delegatee_id, tenantId]
        );
        if (delegateeRes.rows.length === 0) {
            return res.status(404).json({ error: 'Delegatee not found in tenant.' });
        }

        const inserted = await pool.query(
            `INSERT INTO ooo_delegations
             (tenant_id, delegator_id, delegatee_id, scope_type, max_amount_kes, starts_at, ends_at, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
             RETURNING *`,
            [tenantId, req.user.id, delegatee_id, scope_type, Number(max_amount_kes || 0), starts_at, ends_at]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'OOO_DELEGATION_CREATED',
            entityType: 'ooo_delegations',
            entityId: inserted.rows[0].id,
            reason: `Delegated ${scope_type} to user ${delegatee_id}`,
            payload: { delegatee_id, scope_type, max_amount_kes: Number(max_amount_kes || 0), starts_at, ends_at }
        });

        res.status(201).json(inserted.rows[0]);
    } catch (err) {
        next(err);
    }
});

module.exports = router;