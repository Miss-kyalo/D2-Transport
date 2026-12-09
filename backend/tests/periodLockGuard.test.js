const test = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const domainAccessMiddleware = require('../middleware/domainAccessMiddleware');
const {
    extractPeriodMonth,
    resolveFuelStatementPeriodMonth,
    blockLockedPeriodMutations
} = require('../middleware/periodLockGuard');

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

test('extractPeriodMonth resolves explicit period_month or fallback date fields', () => {
    assert.equal(extractPeriodMonth({ body: { period_month: '2026-03' } }), '2026-03');
    assert.equal(extractPeriodMonth({ body: { fuel_date: '2026-02-14' } }), '2026-02');
    assert.equal(extractPeriodMonth({ query: { period_month: '2026-01' } }), '2026-01');
    assert.equal(extractPeriodMonth({ body: {} }), null);
});

test('resolveFuelStatementPeriodMonth checks body, fuel_date, and persisted row', async (t) => {
    const originalQuery = pool.query;
    const queries = [];

    pool.query = async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [{ fuel_date: '2026-03-18' }] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    assert.equal(
        await resolveFuelStatementPeriodMonth({ body: { period_month: '2026-04' } }),
        '2026-04'
    );
    assert.equal(
        await resolveFuelStatementPeriodMonth({ body: { fuel_date: '2026-02-09' } }),
        '2026-02'
    );
    assert.equal(
        await resolveFuelStatementPeriodMonth({ params: { id: '42' }, tenantId: 'tenant-1' }),
        '2026-03'
    );
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0].params, ['42', 'tenant-1']);
});

test('blocks mutations on locked period with HTTP 423 when not overridden', async (t) => {
    const originalQuery = pool.query;
    pool.query = async () => ({
        rows: [{ status: 'Locked', target_close_date: '2026-03-05', locked_at: '2026-03-05T08:00:00Z' }]
    });
    t.after(() => {
        pool.query = originalQuery;
    });

    const middleware = blockLockedPeriodMutations({
        allowAdminOverride: true,
        resolvePeriodMonth: resolveFuelStatementPeriodMonth
    });

    const req = {
        method: 'POST',
        originalUrl: '/api/fuel-statements/import',
        tenantId: 'tenant-1',
        user: { id: 7, role: 'Accounts_Payable', tenant_id: 'tenant-1' },
        userRoles: ['Accounts_Payable'],
        body: { fuel_date: '2026-02-20' }
    };
    const res = createMockRes();
    let nextCalled = false;

    await middleware(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 423);
    assert.match(res.body.error, /Period 2026-02 is locked/i);
});

test('allows Admin override on locked period and writes LOCKED_PERIOD_ADMIN_OVERRIDE audit log', async (t) => {
    const originalQuery = pool.query;
    const originalWriteAuditLog = domainAccessMiddleware.writeAuditLog;
    const auditCalls = [];

    pool.query = async () => ({
        rows: [{ status: 'Locked', target_close_date: '2026-03-05', locked_at: '2026-03-05T08:00:00Z' }]
    });

    // If periodLockGuard destructured writeAuditLog at load time, mock pool.query fallback as well
    domainAccessMiddleware.writeAuditLog = async (_db, entry) => {
        auditCalls.push(entry);
    };

    t.after(() => {
        pool.query = originalQuery;
        domainAccessMiddleware.writeAuditLog = originalWriteAuditLog;
    });

    const middleware = blockLockedPeriodMutations({
        allowAdminOverride: true,
        resolvePeriodMonth: resolveFuelStatementPeriodMonth
    });

    const req = {
        method: 'PATCH',
        originalUrl: '/api/fuel-statements/15',
        tenantId: 'tenant-1',
        user: { id: 1, role: 'Admin', tenant_id: 'tenant-1' },
        userRoles: ['Admin'],
        body: {
            fuel_date: '2026-02-15',
            override_reason: 'Correcting verified supplier invoice after audit sign-off'
        }
    };
    const res = createMockRes();
    let nextCalled = false;

    await middleware(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
    if (typeof domainAccessMiddleware.writeAuditLog === 'function') {
        assert.equal(auditCalls.length, 1);
        assert.equal(auditCalls[0].action, 'LOCKED_PERIOD_ADMIN_OVERRIDE');
        assert.equal(auditCalls[0].entityId, '2026-02');
    }
});