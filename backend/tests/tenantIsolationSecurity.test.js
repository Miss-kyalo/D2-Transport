const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');
const { blockLockedPeriodMutations, extractPeriodMonth } = require('../middleware/periodLockGuard');

async function startServer(t, app) {
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('authenticated tenant cannot be overridden by x-tenant-id', async () => {
    const req = {
        headers: { 'x-tenant-id': 'tenant-b' },
        user: { id: 1, tenant_id: 'tenant-a' },
        get(name) {
            return this.headers[name.toLowerCase()];
        }
    };
    const res = {
        statusCode: 200,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    };
    let nextCalled = false;

    await attachDomainContext(req, res, () => {
        nextCalled = true;
    });

    assert.equal(res.statusCode, 403);
    assert.equal(nextCalled, false);
});

test('HR cannot assign roles or access flags to elevate a user', async (t) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: 1, role: 'HR', tenant_id: 'tenant-a' };
        req.userRoles = ['HR'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/access', require('../routes/customRoleAdminRoutes'));
    const baseUrl = await startServer(t, app);

    const response = await fetch(`${baseUrl}/access/users/2/roles`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'Admin', secondary_roles: ['Admin'] })
    });

    assert.equal(response.status, 403);
});

test('employee payroll actions cannot target another employee', async (t) => {
    const originalQuery = pool.query;
    let databaseCalls = 0;
    pool.query = async () => {
        databaseCalls += 1;
        throw new Error('Unexpected database access');
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: 1, role: 'Driver', tenant_id: 'tenant-a' };
        req.userRoles = ['Driver'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/workspace', require('../routes/hrPayrollHandoverRoutes'));
    const baseUrl = await startServer(t, app);

    for (const [path, body] of [
        ['/payroll/sign-payslip-and-consent', { user_id: 2, period_month: '2026-01', sign_payslip: true }],
        ['/payroll/advance-request', { user_id: 2, period_month: '2026-01', amount_kes: 100 }],
        ['/payroll/dispute', { user_id: 2, period_month: '2026-01', dispute_type: 'salary' }]
    ]) {
        const response = await fetch(`${baseUrl}/workspace${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        assert.equal(response.status, 404, path);
    }

    assert.equal(databaseCalls, 0);
});

test('mechanic handover does not update a username owned outside the tenant', async (t) => {
    const originalQuery = pool.query;
    const calls = [];
    pool.query = async (sql, values) => {
        calls.push({ sql, values });
        return { rows: [] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: 1, role: 'Mechanic', tenant_id: 'tenant-a' };
        req.userRoles = ['Mechanic'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/workspace', require('../routes/hrPayrollHandoverRoutes'));
    const baseUrl = await startServer(t, app);

    const response = await fetch(`${baseUrl}/workspace/garage/handover/mechanic-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            is_new_client: true,
            new_client_username: 'client-from-tenant-b',
            new_client_phone: '+254700000000'
        })
    });

    assert.equal(response.status, 409);
    assert.match(calls[0].sql, /username = \$1 AND tenant_id = \$2 AND role = 'Client'/);
    assert.deepEqual(calls[0].values, ['client-from-tenant-b', 'tenant-a']);
    assert.match(calls[1].sql, /ON CONFLICT \(username\) DO NOTHING/);
    assert.equal(calls.some(({ sql }) => /UPDATE users/i.test(sql)), false);
});

test('QR client choice is one-time, state-checked, and returns only public status fields', async (t) => {
    const originalQuery = pool.query;
    const calls = [];
    pool.query = async (sql, values) => {
        calls.push({ sql, values });
        return calls.length === 1
            ? { rows: [{ id: 8, client_choice: 'shop', quote_status: 'ClientShopSelected' }] }
            : { rows: [] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use(express.json());
    app.use('/workspace', require('../routes/hrPayrollHandoverRoutes'));
    const baseUrl = await startServer(t, app);
    const url = `${baseUrl}/workspace/garage/handover/qr/0123456789abcdef0123/client-choice`;

    const first = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ choice: 'shop' })
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
        id: 8,
        client_choice: 'shop',
        quote_status: 'ClientShopSelected'
    });

    const second = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ choice: 'garage_bill' })
    });
    assert.equal(second.status, 404);
    assert.match(calls[0].sql, /quote_status = 'SentBySupervisor'/);
    assert.match(calls[0].sql, /client_choice IS NULL/);
    assert.deepEqual(calls[0].values, ['shop', 'ClientShopSelected', '0123456789abcdef0123']);
});

test('public trip tracking omits tenant, private document, and internal incident fields', async (t) => {
    const originalQuery = pool.query;
    const trackingCode = `DFL-${'A'.repeat(32)}`;
    let queryCount = 0;
    pool.query = async (sql) => {
        queryCount += 1;
        if (/FROM trips t/i.test(sql)) {
            return {
                rows: [{
                    id: 7,
                    tenant_id: 'tenant-a',
                    tracking_code: trackingCode,
                    origin: 'Nairobi',
                    destination: 'Mombasa',
                    cargo_description: 'Freight',
                    initial_weight: '20',
                    status: 'In-Transit',
                    consignee_name: 'Receiver',
                    ocr_security_stamp_detected: true,
                    manufacturer_name: 'Shipper Ltd',
                    active_plate: 'KAA 123A',
                    active_truck_model: 'Truck',
                    delivery_note_url: '/private/delivery-note',
                    ocr_extracted_client: 'Internal OCR value'
                }]
            };
        }
        if (/FROM trip_legs l/i.test(sql)) {
            return {
                rows: [{
                    id: 3,
                    leg_number: 1,
                    status: 'Active',
                    plate_number: 'KAA 123A',
                    model: 'Truck',
                    driver_name: 'driver-1',
                    tenant_id: 'tenant-a',
                    current_lat: 1.2
                }]
            };
        }
        return {
            rows: [{
                id: 9,
                incident_type: 'Delay',
                location_name: 'Nairobi',
                description: 'Traffic',
                trip_id: 7,
                reported_by_name: 'private-user'
            }]
        };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use('/trips', require('../routes/tripRoutes'));
    const baseUrl = await startServer(t, app);
    const response = await fetch(`${baseUrl}/trips/public/track/${trackingCode}`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        trip: {
            tracking_code: trackingCode,
            origin: 'Nairobi',
            destination: 'Mombasa',
            cargo_description: 'Freight',
            initial_weight: '20',
            status: 'In-Transit',
            consignee_name: 'Receiver',
            ocr_security_stamp_detected: true,
            manufacturer_name: 'Shipper Ltd',
            active_plate: 'KAA 123A',
            active_truck_model: 'Truck'
        },
        legs: [{
            id: 3,
            leg_number: 1,
            status: 'Active',
            plate_number: 'KAA 123A',
            model: 'Truck',
            driver_name: 'driver-1'
        }],
        incidents: [{
            id: 9,
            incident_type: 'Delay',
            location_name: 'Nairobi',
            description: 'Traffic'
        }]
    });

    const previousQueryCount = queryCount;
    const legacyCodeResponse = await fetch(`${baseUrl}/trips/public/track/DFL-123456`);
    assert.equal(legacyCodeResponse.status, 404);
    assert.equal(queryCount, previousQueryCount);
});

test('public reviews cannot select another tenant with a query parameter', async (t) => {
    const originalQuery = pool.query;
    let request;
    pool.query = async (sql, values) => {
        request = { sql, values };
        return { rows: [] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use('/reviews', require('../routes/socialsAuditRoutes'));
    const baseUrl = await startServer(t, app);
    const response = await fetch(`${baseUrl}/reviews/public-reviews?tenant_id=tenant-b`);

    assert.equal(response.status, 200);
    assert.match(request.sql, /tenant_id = 'default_tenant'/);
    assert.equal(request.values, undefined);
});

test('fuel reconciliation checks the LPO stored month rather than request month and allows unlocked periods', async (t) => {
    const originalQuery = pool.query;
    const lockChecks = [];
    let lockStatus = 'Locked';
    pool.query = async (sql, values) => {
        lockChecks.push({ sql, values });
        return lockStatus ? { rows: [{ status: lockStatus }] } : { rows: [] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const middleware = blockLockedPeriodMutations({
        resolvePeriodMonth: async () => '2025-12'
    });
    const req = {
        method: 'POST',
        originalUrl: '/api/operations/ap/fuel-lpos/7/reconcile',
        tenantId: 'tenant-a',
        userRoles: ['Accounts_Payable'],
        body: { period_month: '2026-01' }
    };
    const makeRes = () => ({
        statusCode: 200,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    });

    const lockedRes = makeRes();
    let lockedNextCalled = false;
    await middleware(req, lockedRes, () => {
        lockedNextCalled = true;
    });
    assert.equal(lockedRes.statusCode, 423);
    assert.deepEqual(lockChecks[0].values, ['tenant-a', '2025-12']);
    assert.equal(lockedNextCalled, false);

    lockStatus = null;
    const openRes = makeRes();
    let openNextCalled = false;
    await middleware(req, openRes, () => {
        openNextCalled = true;
    });
    assert.equal(openRes.statusCode, 200);
    assert.equal(openNextCalled, true);
});

test('period guard extracts a month from legacy write dates', () => {
    assert.equal(extractPeriodMonth({ body: { fuel_date: '2025-12-19' } }), '2025-12');
    assert.equal(extractPeriodMonth({ body: { payroll_month: '2026-01' } }), '2026-01');
});

test('executive incident count does not fall back to an unscoped query', async (t) => {
    const originalQuery = pool.query;
    const queries = [];
    pool.query = async (sql, values) => {
        queries.push({ sql, values });
        if (/FROM trip_incidents/i.test(sql)) {
            const error = new Error('column tenant_id does not exist');
            error.code = '42703';
            throw error;
        }
        return { rows: [{}] };
    };
    t.after(() => {
        pool.query = originalQuery;
    });

    const app = express();
    app.use((req, _res, next) => {
        req.user = { id: 1, role: 'Admin', tenant_id: 'tenant-a' };
        req.userRoles = ['Admin'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/executive', require('../routes/bossExecutiveRoutes'));
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
    const baseUrl = await startServer(t, app);

    const response = await fetch(`${baseUrl}/executive/executive-health`);

    assert.equal(response.status, 500);
    const incidentQueries = queries.filter(({ sql }) => /FROM trip_incidents/i.test(sql));
    assert.equal(incidentQueries.length, 1);
    assert.deepEqual(incidentQueries[0].values, ['tenant-a']);
});