const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');

test('garage part issues require an IN_REPAIR job and its own diagnosis pin', async (t) => {
    const client = await pool.connect();
    const releaseClient = client.release.bind(client);
    client.release = () => {};
    await client.query(`
        CREATE TEMP TABLE job_cards (id integer PRIMARY KEY, status text, tractor_id integer, trailer_id integer);
        CREATE TEMP TABLE inspection_pins_3d (id integer PRIMARY KEY, job_card_id integer, stage text, created_by integer);
        CREATE TEMP TABLE users (id integer PRIMARY KEY, role text);
        CREATE TEMP TABLE inventory_items (id integer PRIMARY KEY, qty_on_hand integer, qty_reserved integer);
        CREATE TEMP TABLE stock_movements (
            id serial PRIMARY KEY, item_id integer, job_card_id integer, movement_type text,
            qty integer, batch_photo_url text, inspection_pin_id integer, actor_name text, idempotency_key text
        );
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY, tenant_id text, delegator_id integer,
            delegatee_id integer, scope_type text, max_amount_kes numeric(14,2),
            is_active boolean, starts_at timestamp, ends_at timestamp
        );
        INSERT INTO job_cards VALUES (1, 'DIAGNOSING', 1, NULL), (2, 'IN_REPAIR', 2, NULL);
        INSERT INTO users VALUES (1, 'Storekeeper'), (2, 'Mechanic');
        INSERT INTO inspection_pins_3d VALUES (1, 1, 'DIAGNOSIS', 2), (2, 2, 'INTAKE', 2);
        INSERT INTO inventory_items VALUES (1, 5, 1);
        INSERT INTO stock_movements (item_id, job_card_id, movement_type, qty, actor_name)
        VALUES (1, 1, 'RESERVED', 1, 'Mechanic');
        ALTER TABLE job_cards ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE inspection_pins_3d ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE users ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE inventory_items ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE stock_movements ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        INSERT INTO job_cards (id, status, tractor_id, trailer_id, tenant_id)
        VALUES (3, 'IN_REPAIR', 1, NULL, 'other_tenant');
        INSERT INTO inspection_pins_3d (id, job_card_id, stage, created_by, tenant_id)
        VALUES (3, 3, 'DIAGNOSIS', 2, 'other_tenant');
    `);

    const originalQuery = pool.query;
    const originalConnect = pool.connect;
    pool.query = client.query.bind(client);
    pool.connect = async () => client;
    const token = mockSessions();
    const app = express();
    app.use(express.json());
    app.use(require('../middleware/authMiddleware').verifyToken);
    app.use(attachDomainContext);
    app.use('/garage', require('../routes/legacyGarageRoutes'));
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

    async function issue(jobId, body) {
        const response = await fetch(
            `http://127.0.0.1:${server.address().port}/garage/job-cards/${jobId}/issue-part`,
            {
                method: 'POST',
                headers: { authorization: `Bearer ${token(1, 'Storekeeper')}`, 'content-type': 'application/json' },
                body: JSON.stringify({ item_id: 1, qty: 1, ...body })
            }
        );
        return { status: response.status, data: await response.json() };
    }

    assert.equal((await issue(1, {})).status, 400);
    assert.equal((await issue(1, { inspection_pin_id: 2 })).status, 409);
    assert.equal((await issue(1, { inspection_pin_id: 1 })).status, 409);

    await client.query(`UPDATE job_cards SET status = 'IN_REPAIR' WHERE id = 1`);
    const issued = await issue(1, { inspection_pin_id: 1 });
    assert.equal(issued.status, 201);
    assert.equal((await issue(1, { inspection_pin_id: 1 })).status, 409);
    assert.deepEqual(
        (await client.query('SELECT qty_on_hand, qty_reserved FROM inventory_items WHERE id = 1')).rows[0],
        { qty_on_hand: 4, qty_reserved: 0 }
    );
    assert.equal(
        (await client.query("SELECT inspection_pin_id FROM stock_movements WHERE movement_type = 'ISSUED'")).rows[0].inspection_pin_id,
        1
    );

    const crossTenant = await issue(3, { inspection_pin_id: 3 });
    assert.ok([403, 404].includes(crossTenant.status));
});