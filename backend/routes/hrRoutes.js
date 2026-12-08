const bcrypt = require('bcrypt');
const express = require('express');
const pool = require('../config/db');
const upload = require('../middleware/uploadMiddleware');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();
const hrWriters = [verifyToken, requireAnyDomainRole('HR', 'Admin')];
const hrReaders = [verifyToken, requireAnyDomainRole('HR', 'Admin', 'Boss', 'Auditor')];
const provisionableRoles = [
    'Admin', 'HR', 'Accounts_Payable', 'Accounts_Receivable', 'Dispatcher',
    'FleetManager', 'Mechanic', 'GarageLead', 'Driver', 'Manufacturer',
    'Client', 'SpotClient', 'PayrollAccountant', 'PayrollOfficer', 'Storekeeper',
    'Middleman', 'Auditor', 'Boss'
];

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.post('/onboard-user', ...hrWriters, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const {
        username,
        email,
        password,
        role,
        company_name,
        phone_number,
        allowed_accounts_modules = [],
        bank_account_number,
        bank_branch_code
    } = req.body || {};

    if (typeof username !== 'string' || !username.trim() || username.trim().length > 100 ||
        typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.trim().length > 150 ||
        typeof password !== 'string' || Buffer.byteLength(password, 'utf8') < 12 || Buffer.byteLength(password, 'utf8') > 72 ||
        !provisionableRoles.includes(role) ||
        typeof phone_number !== 'string' || !phone_number.trim() || phone_number.trim().length > 30 ||
        (company_name !== undefined && company_name !== null &&
            (typeof company_name !== 'string' || company_name.length > 150)) ||
        !Array.isArray(allowed_accounts_modules) ||
        allowed_accounts_modules.some((module) => typeof module !== 'string' || module.length > 80)) {
        return res.status(400).json({
            error: 'Provide a valid username, email, password (12–72 UTF-8 bytes), role, phone, company name, and accounts module list.'
        });
    }

    try {
        const passwordHash = await bcrypt.hash(password, 10);
        const initialStatus = ['Manufacturer', 'Client', 'SpotClient'].includes(role)
            ? 'Active'
            : 'Pending_HR';
        const normalizedUsername = username.trim();
        const normalizedEmail = email.trim().toLowerCase();
        const normalizedPhone = phone_number.trim();

        const result = await pool.query(
            `INSERT INTO users (
                tenant_id, username, email, password_hash, role, company_name, phone_number,
                onboarding_status, allowed_accounts_modules, bank_account_number, bank_branch_code
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING id, tenant_id, username, email, role, phone_number, onboarding_status`,
            [
                tenantId,
                normalizedUsername,
                normalizedEmail,
                passwordHash,
                role,
                company_name?.trim() || null,
                normalizedPhone,
                initialStatus,
                JSON.stringify(allowed_accounts_modules),
                bank_account_number || null,
                bank_branch_code || null
            ]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'HR_USER_ONBOARDED',
            entityType: 'users',
            entityId: result.rows[0].id,
            reason: `Provisioned user ${normalizedUsername} with role ${role}`,
            payload: {
                username: normalizedUsername,
                email: normalizedEmail,
                role,
                onboarding_status: initialStatus
            }
        });

        res.status(201).json({ message: 'Account provisioned.', user: result.rows[0] });
    } catch (error) {
        if (error.code === '23505') {
            return res.status(409).json({ error: 'Username, email, or phone number is already registered.' });
        }
        console.error('Failed to provision user:', error);
        res.status(500).json({ error: 'Server error provisioning account.' });
    }
});

router.post('/users/:userId/documents', ...hrWriters, upload.single('document'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Document file is required.' });
    }

    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const { userId } = req.params;
    const { doc_type, doc_number, expiry_date, is_verified } = req.body || {};
    if (!doc_type || !doc_number) {
        return res.status(400).json({ error: 'Document type and number are required.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const userCheck = await client.query(
            `SELECT id, username, onboarding_status FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [userId, tenantId]
        );
        if (!userCheck.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'User not found in this tenant.' });
        }

        const docVerified = is_verified === true || is_verified === 'true';
        const document = await client.query(
            `INSERT INTO employee_documents (
                tenant_id, user_id, doc_type, doc_number, file_url, expiry_date, is_verified, verified_by
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (user_id, doc_type) DO UPDATE SET
                tenant_id = EXCLUDED.tenant_id,
                doc_number = EXCLUDED.doc_number,
                file_url = EXCLUDED.file_url,
                expiry_date = EXCLUDED.expiry_date,
                is_verified = EXCLUDED.is_verified,
                verified_by = EXCLUDED.verified_by,
                uploaded_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [
                tenantId,
                userId,
                doc_type,
                doc_number,
                `/uploads/${req.file.filename}`,
                expiry_date || null,
                docVerified,
                req.user.id
            ]
        );

        const verifiedDocuments = await client.query(
            `SELECT COUNT(DISTINCT doc_type) AS count
             FROM employee_documents
             WHERE user_id = $1
               AND tenant_id = $2
               AND is_verified = TRUE
               AND doc_type IN ('KRA_PIN', 'NSSF', 'SHA')`,
            [userId, tenantId]
        );
        const activated = Number(verifiedDocuments.rows[0].count) === 3;

        if (activated) {
            await client.query(
                `UPDATE users SET onboarding_status = 'Active' WHERE id = $1 AND tenant_id = $2`,
                [userId, tenantId]
            );
        }

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'HR_EMPLOYEE_DOCUMENT_UPSERTED',
            entityType: 'employee_documents',
            entityId: document.rows[0].id,
            reason: `Uploaded/updated ${doc_type} for user ${userId}`,
            payload: {
                user_id: userId,
                doc_type,
                doc_number,
                is_verified: docVerified,
                account_activated: activated
            }
        });

        await client.query('COMMIT');
        res.json({
            document: document.rows[0],
            accountActivated: activated
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Failed to save employee document:', error);
        res.status(500).json({ error: 'Server error saving employee document.' });
    } finally {
        client.release();
    }
});

router.get('/compliance-audit', ...hrReaders, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT u.id, u.username, u.role, u.phone_number, u.onboarding_status,
                    COALESCE(json_agg(json_build_object(
                        'doc_type', d.doc_type,
                        'doc_number', d.doc_number,
                        'is_verified', d.is_verified,
                        'expiry_date', d.expiry_date
                    )) FILTER (WHERE d.id IS NOT NULL), '[]') AS documents
             FROM users u
             LEFT JOIN employee_documents d ON d.user_id = u.id AND d.tenant_id = u.tenant_id
             WHERE u.tenant_id = $1
               AND u.role NOT IN ('Manufacturer', 'Client', 'SpotClient')
             GROUP BY u.id
             ORDER BY u.username`,
            [tenantId]
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Failed to run compliance audit:', error);
        res.status(500).json({ error: 'Server error loading compliance audit.' });
    }
});

module.exports = router;