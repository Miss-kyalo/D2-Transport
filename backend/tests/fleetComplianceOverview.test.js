const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');

test('fleet compliance overview groups documents and derives expiry states', async (t) => {
    const client = await pool.connect();
    const releaseClient = client.release.bind(client);
    client.release = () => {};
    await client.query(`
        CREATE TEMP TABLE trucks (
            id integer PRIMARY KEY, plate_number text, model text, capacity_tons numeric, status text
        );
        CREATE TEMP TABLE truck_compliance_docs (
            id serial PRIMARY KEY, truck_id integer, doc_type text, certificate_number text,
            issue_date date, expiry_date date, cloud_file_url text, is_active boolean
        );
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY, tenant_id text, delegator_id integer,
            delegatee_id integer, scope_type text, max_amount_kes numeric(14,2),
            is_active boolean, starts_at timestamp, ends_at timestamp
        );
        INSERT INTO trucks VALUES (1, 'KDA 001A', 'Truck A', 30, 'Available'), (2, 'KDB 002B', 'Truck B', 25, 'Available');
        INSERT INTO truck_compliance_docs
            (truck_id, doc_type, certificate_number, issue_date, expiry_date, cloud_file_url, is_active)
        VALUES
            (1, 'Insurance', 'POL-1', CURRENT_DATE - 30, CURRENT_DATE - 1, '/uploads/policy.pdf', TRUE),
            (1, 'Inspection', 'INS-1', CURRENT_DATE - 10, CURRENT_DATE + 10, '/uploads/inspection.pdf', FALSE);
        ALTER TABLE trucks ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE truck_compliance_docs ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        INSERT INTO trucks (id, plate_number, model, capacity_tons, status, tenant_id)
        VALUES (3, 'KDC 003C', 'Truck C', 28, 'Available', 'other_tenant');
        INSERT INTO truck_compliance_docs
            (truck_id, doc_type, certificate_number, issue_date, expiry_date, cloud_file_url, is_active, tenant_id)
        VALUES
            (3, 'Insurance', 'POL-OTHER', CURRENT_DATE - 10, CURRENT_DATE + 30, '/uploads/other_tenant/policy.pdf', TRUE, 'other_tenant');
    `);

    const originalQuery = pool.query;
    const originalConnect = pool.connect;
    pool.query = client.query.bind(client);
    pool.connect = async () => client;
    const token = mockSessions();
    const app = express();
    app.use(require('../middleware/authMiddleware').verifyToken);
    app.use(attachDomainContext);
    app.use('/trucks', require('../routes/truckRoutes'));
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        pool.query = originalQuery;
        pool.connect = originalConnect;
        releaseClient();
        await pool.end();
    });

    async function get(role) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/trucks/compliance/overview`, {
            headers: { authorization: `Bearer ${token(1, role)}` }
        });
        return { status: response.status, data: await response.json() };
    }

    assert.equal((await get('Driver')).status, 403);
    const response = await get('FleetManager');
    assert.equal(response.status, 200);
    assert.equal(response.data.trucks.length, 2);
    const expiredTruck = response.data.trucks.find((truck) => truck.id === 1);
    assert.equal(expiredTruck.documents.length, 2);
    assert.equal(expiredTruck.documents.find((document) => document.is_active).compliance_status, 'EXPIRED');
    assert.equal(expiredTruck.documents.find((document) => !document.is_active).compliance_status, 'SUPERSEDED');
    assert.deepEqual(response.data.trucks.find((truck) => truck.id === 2).documents, []);
});