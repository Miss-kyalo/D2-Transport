const bcrypt = require('bcrypt');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomUUID, randomInt, createHmac, timingSafeEqual } = require('crypto');
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');
const jwtSecret = require('../config/jwtSecret');
const loginThrottle = require('../middleware/loginThrottle');
const mfaEmail = require('../utils/mfaEmail');

const router = express.Router();
const externalRoles = ['Manufacturer', 'Client', 'SpotClient'];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function resolveTenant(req, fallback = 'default_tenant') {
    return req?.tenantId || req?.user?.tenant_id || fallback;
}

function resolveRoles(req, user = null) {
    if (Array.isArray(req?.userRoles) && req.userRoles.length) return req.userRoles;
    if (user?.role) return [user.role];
    if (req?.user?.role) return [req.user.role];
    return [];
}

function codeHash(id, code) {
    return createHmac('sha256', jwtSecret()).update(`${id}:${code}`).digest('hex');
}

async function createSession(user, database = pool, mfaVerified = false) {
    const tenantId = user.tenant_id || 'default_tenant';
    const sessionId = randomUUID();
    const token = jwt.sign({ id: user.id, sid: sessionId, tenant_id: tenantId }, jwtSecret(), {
        expiresIn: '8h',
        algorithm: 'HS256'
    });
    await database.query(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, expires_at, mfa_verified)
         VALUES ($1, $2, $3, NOW() + INTERVAL '8 hours', $4)`,
        [sessionId, tenantId, user.id, mfaVerified]
    );
    return {
        token,
        role: user.role,
        tenant_id: tenantId,
        user: {
            id: user.id,
            tenant_id: tenantId,
            username: user.username,
            role: user.role,
            company_name: user.company_name
        }
    };
}

router.post('/login', loginThrottle, async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || !username.trim() || username.length > 100 ||
        typeof password !== 'string' || !password || password.length > 1024) {
        return res.status(400).json({ error: 'Username and password are required.' });
    }

    try {
        const result = await pool.query('SELECT * FROM users WHERE username = $1', [username.trim()]);
        const user = result.rows[0];

        if (!user || !await bcrypt.compare(password, user.password_hash)) {
            return res.status(401).json({ error: 'Invalid credentials.' });
        }

        if (user.onboarding_status && user.onboarding_status !== 'Active') {
            return res.status(403).json({ error: `Account is ${user.onboarding_status}. Contact HR.` });
        }

        const tenantId = user.tenant_id || 'default_tenant';
        const actorRoles = resolveRoles(req, user);

        if (process.env.EMAIL_MFA_ENABLED === 'true' && !externalRoles.includes(user.role)) {
            if (typeof user.email !== 'string' || !user.email.trim()) {
                return res.status(403).json({ error: 'Contact HR to register an email address before signing in.' });
            }
            const challengeId = randomUUID();
            const code = String(randomInt(0, 1000000)).padStart(6, '0');
            await pool.query(
                `INSERT INTO email_mfa_challenges (id, tenant_id, user_id, email, code_hash, expires_at)
                 VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '10 minutes')`,
                [challengeId, tenantId, user.id, user.email, codeHash(challengeId, code)]
            );
            try {
                await mfaEmail.sendCode(user.email, code);
            } catch (error) {
                console.error('MFA email delivery failed:', error.message);
                try {
                    await pool.query(
                        'UPDATE email_mfa_challenges SET consumed_at = NOW() WHERE id = $1 AND tenant_id = $2',
                        [challengeId, tenantId]
                    );
                } catch (cleanupError) {
                    console.error('Failed to invalidate undelivered MFA challenge:', cleanupError);
                }
                return res.status(503).json({ error: 'Could not deliver the sign-in code. Contact your administrator.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: user.id,
                actorRoles,
                action: 'AUTH_MFA_CHALLENGE_ISSUED',
                entityType: 'email_mfa_challenges',
                entityId: challengeId,
                reason: 'Email MFA challenge sent',
                payload: { username: user.username }
            });

            return res.json({ mfa_required: true, challenge_id: challengeId });
        }

        const session = await createSession(user);
        await writeAuditLog(pool, {
            tenantId,
            actorId: user.id,
            actorRoles,
            action: 'AUTH_LOGIN_SUCCESS',
            entityType: 'auth_sessions',
            entityId: user.id,
            reason: 'Direct session login',
            payload: { username: user.username, role: user.role }
        });

        return res.json(session);
    } catch (error) {
        console.error('Login failed:', error);
        return res.status(500).json({ error: 'Server error during login.' });
    }
});

router.post('/verify-email-code', async (req, res) => {
    const { challenge_id: challengeId, code } = req.body || {};
    if (typeof challengeId !== 'string' || !uuidPattern.test(challengeId) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'A valid sign-in challenge and six-digit code are required.' });
    }
    let client;
    try {
        const attempted = await pool.query(
            `UPDATE email_mfa_challenges SET attempts = attempts + 1
             WHERE id = $1 AND consumed_at IS NULL AND expires_at > NOW() AND attempts < 5
             RETURNING tenant_id, code_hash`,
            [challengeId]
        );
        if (!attempted.rowCount) return res.status(403).json({ error: 'Invalid or expired sign-in code.' });
        const storedHash = Buffer.from(attempted.rows[0].code_hash, 'hex');
        const expectedHash = Buffer.from(codeHash(challengeId, code), 'hex');
        if (storedHash.length !== expectedHash.length || !timingSafeEqual(storedHash, expectedHash)) {
            return res.status(403).json({ error: 'Invalid or expired sign-in code.' });
        }
        client = await pool.connect();
        await client.query('BEGIN');
        const result = await client.query(
            `UPDATE email_mfa_challenges c SET consumed_at = NOW()
             FROM users u
             WHERE c.id = $1
               AND c.user_id = u.id
               AND c.tenant_id = u.tenant_id
               AND c.consumed_at IS NULL
               AND c.expires_at > NOW()
               AND c.email = u.email
               AND (u.onboarding_status IS NULL OR u.onboarding_status = 'Active')
             RETURNING u.id, u.tenant_id, u.username, u.role, u.company_name`,
            [challengeId]
        );
        if (!result.rowCount) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Invalid or expired sign-in code.' });
        }
        const verifiedUser = result.rows[0];
        const session = await createSession(verifiedUser, client, true);
        await writeAuditLog(client, {
            tenantId: verifiedUser.tenant_id || 'default_tenant',
            actorId: verifiedUser.id,
            actorRoles: [verifiedUser.role],
            action: 'AUTH_MFA_VERIFIED',
            entityType: 'auth_sessions',
            entityId: verifiedUser.id,
            reason: 'Email MFA code verified',
            payload: { challenge_id: challengeId, username: verifiedUser.username }
        });
        await client.query('COMMIT');
        return res.json(session);
    } catch (error) {
        if (client) {
            try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('MFA rollback failed:', rollbackError); }
        }
        console.error('MFA verification failed:', error);
        return res.status(503).json({ error: 'Could not verify the sign-in code.' });
    } finally {
        if (client) client.release();
    }
});

router.post('/logout', verifyToken, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        await pool.query(
            `UPDATE auth_sessions
             SET revoked_at = NOW()
             WHERE id = $1 AND user_id = $2 AND tenant_id = $3 AND revoked_at IS NULL`,
            [req.user.session_id, req.user.id, tenantId]
        );
        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user.id,
            actorRoles: resolveRoles(req),
            action: 'AUTH_LOGOUT',
            entityType: 'auth_sessions',
            entityId: req.user.session_id,
            reason: 'User logged out and revoked session',
            payload: { user_id: req.user.id }
        });
        res.json({ message: 'Session revoked.' });
    } catch (error) {
        console.error('Logout failed:', error);
        res.status(503).json({ error: 'Could not revoke session. Please try again.' });
    }
});

router.get('/manufacturers', verifyToken, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT id, username, company_name
             FROM users
             WHERE tenant_id = $1 AND role = 'Manufacturer'
             ORDER BY username`,
            [tenantId]
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Failed to fetch manufacturers:', error);
        res.status(500).json({ error: 'Server error fetching manufacturers.' });
    }
});

router.get(
    '/users',
    verifyToken,
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const result = await pool.query(
                `SELECT id, username, role, company_name
                 FROM users
                 WHERE tenant_id = $1 AND role IN ('Driver', 'Manufacturer')
                 ORDER BY username`,
                [tenantId]
            );
            res.json(result.rows);
        } catch (error) {
            console.error('Failed to fetch dashboard users:', error);
            res.status(500).json({ error: 'Server error fetching dashboard users.' });
        }
    }
);

module.exports = router;