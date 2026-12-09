const { randomUUID } = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../../config/db');
const jwtSecret = require('../../config/jwtSecret');

function resolveTestSecret() {
    try {
        return jwtSecret();
    } catch {
        return process.env.JWT_SECRET || 'test-jwt-secret';
    }
}

function mockSessions() {
    const sessions = new Map();
    const originalQuery = pool.query;

    pool.query = function (sql, values, ...rest) {
        const normalizedSql = typeof sql === 'string' ? sql.replace(/\s+/g, ' ').trim() : '';
        if (normalizedSql.includes('FROM auth_sessions s JOIN users u') && Array.isArray(values)) {
            const user = sessions.get(values[0]);
            const matchesId = user && user.id === values[1];
            const matchesTenant = !values[2] || user?.tenant_id === values[2];
            const rows = matchesId && matchesTenant ? [user] : [];
            return Promise.resolve({ rows, rowCount: rows.length });
        }
        return originalQuery.call(pool, sql, values, ...rest);
    };

    return (id, role, username = role, attributes = {}) => {
        const sid = randomUUID();
        const sessionUser = {
            id,
            role,
            username,
            company_name: null,
            tenant_id: 'default_tenant',
            ...attributes
        };
        sessions.set(sid, sessionUser);
        return jwt.sign(
            { id, sid, tenant_id: sessionUser.tenant_id },
            resolveTestSecret(),
            { algorithm: 'HS256' }
        );
    };
}

module.exports = { mockSessions };