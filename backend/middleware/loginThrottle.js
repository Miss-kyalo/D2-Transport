const { createHash } = require('crypto');
const pool = require('../config/db');

const WINDOW_SECONDS = 15 * 60;
const MAX_IP_ATTEMPTS = 100;
const MAX_IP_ACCOUNT_ATTEMPTS = 20;
const MAX_ACCOUNT_ATTEMPTS = 40;

function resolveTenantId(req) {
    const raw = req?.tenantId || req?.headers?.['x-tenant-id'] || 'default_tenant';
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'default_tenant';
}

async function consume(key, tenantId = null) {
    const keyHash = createHash('sha256').update(key).digest('hex');
    const result = await pool.query(
        `INSERT INTO login_attempt_windows (key_hash, started_at, attempts)
         VALUES ($1, NOW(), 1)
         ON CONFLICT (key_hash) DO UPDATE
         SET attempts = CASE WHEN login_attempt_windows.started_at <= NOW() - ($2 * INTERVAL '1 second')
                             THEN 1 ELSE login_attempt_windows.attempts + 1 END,
             started_at = CASE WHEN login_attempt_windows.started_at <= NOW() - ($2 * INTERVAL '1 second')
                               THEN NOW() ELSE login_attempt_windows.started_at END
         RETURNING attempts, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (started_at + ($2 * INTERVAL '1 second') - NOW()))))::int AS retry_after`,
        [keyHash, WINDOW_SECONDS]
    );
    void tenantId;
    return result.rows[0];
}

function rejectTooManyAttempts(res, retryAfter) {
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Too many login attempts. Please try again later.' });
}

async function loginThrottle(req, res, next) {
    const username = typeof req.body?.username === 'string'
        ? req.body.username.trim().toLowerCase().slice(0, 100)
        : '';
    const tenantId = resolveTenantId(req);

    try {
        const address = req.ip || req.socket?.remoteAddress;
        if (!address) {
            return res.status(503).json({ error: 'Login temporarily unavailable.' });
        }

        const ipWindow = await consume(`ip:${address}`, tenantId);
        if (ipWindow.attempts === 1) {
            await pool.query("DELETE FROM login_attempt_windows WHERE started_at < NOW() - INTERVAL '1 day'");
        }
        if (ipWindow.attempts > MAX_IP_ATTEMPTS) {
            return rejectTooManyAttempts(res, ipWindow.retry_after);
        }

        const ipAccountWindow = await consume(`account:${tenantId}:${address}:${username}`, tenantId);
        if (ipAccountWindow.attempts > MAX_IP_ACCOUNT_ATTEMPTS) {
            return rejectTooManyAttempts(res, ipAccountWindow.retry_after);
        }

        if (username) {
            const accountWindow = await consume(`user:${tenantId}:${username}`, tenantId);
            if (accountWindow.attempts > MAX_ACCOUNT_ATTEMPTS) {
                return rejectTooManyAttempts(res, accountWindow.retry_after);
            }
        }

        return next();
    } catch (error) {
        console.error('Login throttling failed:', error);
        return res.status(503).json({ error: 'Login temporarily unavailable.' });
    }
}

module.exports = loginThrottle;