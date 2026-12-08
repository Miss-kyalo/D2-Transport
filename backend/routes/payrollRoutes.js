const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields
} = require('../middleware/domainAccessMiddleware');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.use(verifyToken);

// Get all drivers & staff eligible for payroll
router.get(
    '/staff',
    requireAnyDomainRole('PayrollAccountant', 'PayrollOfficer', 'HR', 'Admin', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const result = await pool.query(
                `SELECT id, username, role, basic_pay, housing_allowance, off_pay, bank_account_number
                 FROM users
                 WHERE tenant_id = $1
                   AND role IN ('Driver', 'Mechanic', 'GarageLead', 'Dispatcher', 'FleetManager', 'HR', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'PayrollOfficer', 'Storekeeper')
                 ORDER BY username ASC`,
                [tenantId]
            );
            res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
        } catch (err) {
            res.status(500).json({ error: 'Server error fetching payroll staff.' });
        }
    }
);

// Get generated payslips for a specific month (e.g., '2026-11')
router.get(
    '/cycles/:monthYear',
    requireAnyDomainRole('PayrollAccountant', 'PayrollOfficer', 'Admin', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { monthYear } = req.params;

            if (typeof monthYear !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthYear)) {
                return res.status(400).json({ error: 'monthYear must be in YYYY-MM format.' });
            }

            const result = await pool.query(
                `SELECT p.*, u.username, u.role, u.bank_account_number
                 FROM driver_payrolls p
                 JOIN users u ON p.driver_id = u.id AND u.tenant_id = p.tenant_id
                 WHERE p.tenant_id = $1 AND p.month_year = $2
                 ORDER BY u.username ASC`,
                [tenantId, monthYear]
            );
            res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
        } catch (err) {
            res.status(500).json({ error: 'Server error fetching payroll cycle.' });
        }
    }
);

router.post(
    '/generate',
    requireAnyDomainRole('PayrollAccountant', 'PayrollOfficer', 'Admin'),
    (_req, res) => {
        res.status(410).json({ error: 'Legacy payroll is read-only. Use the statutory payroll workflow.' });
    }
);

// Driver: View Own Payslips
router.get(
    '/my-payslips',
    requireAnyDomainRole('Driver', 'Mechanic', 'GarageLead', 'Dispatcher', 'FleetManager', 'HR', 'Accounts_Payable', 'Accounts_Receivable', 'PayrollAccountant', 'PayrollOfficer', 'Storekeeper', 'Admin'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const result = await pool.query(
                `SELECT *
                 FROM driver_payrolls
                 WHERE driver_id = $1 AND tenant_id = $2
                 ORDER BY month_year DESC`,
                [req.user.id, tenantId]
            );
            res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
        } catch (err) {
            res.status(500).json({ error: 'Server error fetching your payslips.' });
        }
    }
);

router.patch(
    '/:id/acknowledge',
    requireAnyDomainRole('Driver', 'Admin'),
    (_req, res) => {
        res.status(410).json({ error: 'Legacy payslips are read-only and cannot be acknowledged or changed.' });
    }
);

router.patch(
    '/:id/release',
    requireAnyDomainRole('Accounts_Payable', 'Admin'),
    (_req, res) => {
        res.status(410).json({ error: 'Legacy payslips are read-only and cannot be released or changed.' });
    }
);

module.exports = router;