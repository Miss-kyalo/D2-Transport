const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';

test('shared parts require storekeeper approval and issue stock once', async (t) => {
    const client = await pool.connect();
    await client.query(`
        CREATE TEMP TABLE garage_work_orders (id integer PRIMARY KEY, status text, driver_id integer, assigned_mechanic_id integer, billing_currency text, parts_cost numeric(12,2), total_estimate numeric(12,2), job_card_id integer);
        CREATE TEMP TABLE job_cards (id integer PRIMARY KEY, job_number text, status text, created_at timestamptz DEFAULT now());
        CREATE TEMP TABLE inspection_pins_3d (id integer PRIMARY KEY, job_card_id integer, stage text, mesh_zone text, severity text, notes text, created_by integer);
        CREATE TEMP TABLE inventory_items (id bigint PRIMARY KEY, part_name text, sku text, qty_on_hand integer, qty_reserved integer, unit_cost numeric(12,2));
        CREATE TEMP TABLE users (id integer PRIMARY KEY, username text, role text);
        CREATE TEMP TABLE garage_part_requests (
            id bigserial PRIMARY KEY, work_order_id integer, item_id bigint, qty integer,
            status text DEFAULT 'Pending', requested_by integer, reviewed_by integer, issued_by integer,
            created_at timestamptz DEFAULT now(), reviewed_at timestamptz, issued_at timestamptz,
            unit_cost_at_issue numeric(12,2)
        );
        CREATE TEMP TABLE stock_movements (item_id bigint, work_order_id integer, movement_type text, qty integer, inspection_pin_id integer, actor_name text);
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY, tenant_id text, delegator_id integer,
            delegatee_id integer, scope_type text, max_amount_kes numeric(14,2),
            is_active boolean, starts_at timestamp, ends_at timestamp
        );
        INSERT INTO job_cards (id, job_number, status) VALUES (1, 'JC-1', 'IN_REPAIR'), (2, 'JC-2', 'IN_REPAIR');
        INSERT INTO inspection_pins_3d VALUES (1, 1, 'DIAGNOSIS', 'front_brake', 'HIGH', 'Brake fault', 1), (2, 2, 'DIAGNOSIS', 'front_brake', 'HIGH', 'Brake fault', 1);
        INSERT INTO garage_work_orders VALUES (1, 'In Bay', NULL, NULL, 'KES', 100, 150, 1), (2, 'In Bay', NULL, NULL, 'USD', 0, 0, 2);
        INSERT INTO inventory_items VALUES (1, 'Fuel filter', 'FLT-1', 5, 0, 25.50);
        INSERT INTO users VALUES (1, 'mechanic', 'Mechanic'), (2, 'storekeeper', 'Storekeeper'), (3, 'driver', 'Driver');
        ALTER TABLE garage_work_orders ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE job_cards ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE inspection_pins_3d ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE inventory_items ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE users ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE garage_part_requests ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE stock_movements ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        INSERT INTO job_cards (id, job_number, status, tenant_id) VALUES (3, 'JC-3', 'IN_REPAIR', 'other_tenant');
        INSERT INTO garage_work_orders (id, status, driver_id, assigned_mechanic_id, billing_currency, parts_cost, total_estimate, job_card_id, tenant_id)
        VALUES (3, 'In Bay', NULL, NULL, 'KES', 0, 0, 3, 'other_tenant');
    `);
    const realConnect = pool.connect;
    const realQuery = pool.query;
    pool.connect = async () => ({ query: client.query.bind(client), release() {} });
    pool.query = client.query.bind(client);
    const token = mockSessions();
    const app = express();
    app.use(express.json());
    app.use(require('../middleware/authMiddleware').verifyToken);
    app.use(attachDomainContext);
    app.use('/garage', require('../routes/sharedWorkbenchRoutes'));
    app.use('/garage', require('../routes/garageRoutes'));
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        pool.connect = realConnect;
        pool.query = realQuery;
        client.release();
        await pool.end();
    });
    const url = `http://127.0.0.1:${server.address().port}/garage`;
    const mechanic = token(1, 'Mechanic', 'mechanic');
    const keeper = token(2, 'Storekeeper', 'storekeeper');
    async function call(path, auth, method, body) {
        const response = await fetch(url + path, {
            method,
            headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
    }

    assert.equal((await call('/shared-workbench/1/assignment', mechanic, 'PATCH', { driver_id: 3, mechanic_id: 1 })).status, 200);
    assert.equal((await call('/shared-workbench/1/assignment', mechanic, 'PATCH', { driver_id: 1, mechanic_id: 3 })).status, 400);
    assert.deepEqual((await client.query('SELECT driver_id, assigned_mechanic_id FROM garage_work_orders WHERE id = 1')).rows[0], { driver_id: 3, assigned_mechanic_id: 1 });
    const created = await call('/shared-workbench/1/parts', mechanic, 'POST', { item_id: 1, qty: 2 });
    assert.equal(created.status, 201);
    const id = created.data.request.id;
    assert.equal((await call(`/shared-workbench/parts/${id}`, mechanic, 'PATCH', { action: 'reserve' })).status, 403);
    assert.equal((await call('/work-orders/1', mechanic, 'PATCH', { status: 'Completed' })).status, 409);
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'issue', inspection_pin_id: 1 })).status, 409);
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'reserve' })).status, 200);
    let stock = (await client.query('SELECT qty_on_hand, qty_reserved FROM inventory_items WHERE id = 1')).rows[0];
    assert.deepEqual(stock, { qty_on_hand: 5, qty_reserved: 2 });
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'issue' })).status, 400);
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'issue', inspection_pin_id: 999 })).status, 409);
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'issue', inspection_pin_id: 1 })).status, 200);
    assert.equal((await call(`/shared-workbench/parts/${id}`, keeper, 'PATCH', { action: 'issue', inspection_pin_id: 1 })).status, 409);
    stock = (await client.query('SELECT qty_on_hand, qty_reserved FROM inventory_items WHERE id = 1')).rows[0];
    assert.deepEqual(stock, { qty_on_hand: 3, qty_reserved: 0 });
    const cost = (await client.query('SELECT parts_cost, total_estimate FROM garage_work_orders WHERE id = 1')).rows[0];
    assert.deepEqual(cost, { parts_cost: '151.00', total_estimate: '201.00' });
    assert.equal((await client.query('SELECT unit_cost_at_issue FROM garage_part_requests WHERE id = $1', [id])).rows[0].unit_cost_at_issue, '25.50');
    assert.equal((await client.query("SELECT inspection_pin_id FROM stock_movements WHERE movement_type = 'ISSUED' AND work_order_id = 1")).rows[0].inspection_pin_id, 1);
    assert.equal((await call('/work-orders/1', mechanic, 'PATCH', { parts_cost: 100, expected_parts_cost: 100 })).status, 409);
    const movements = (await client.query('SELECT movement_type, qty FROM stock_movements ORDER BY ctid')).rows;
    assert.deepEqual(movements, [{ movement_type: 'RESERVED', qty: 2 }, { movement_type: 'ISSUED', qty: 2 }]);

    const tooMany = await call('/shared-workbench/1/parts', mechanic, 'POST', { item_id: 1, qty: 4 });
    assert.equal((await call(`/shared-workbench/parts/${tooMany.data.request.id}`, keeper, 'PATCH', { action: 'reserve' })).status, 409);
    assert.equal((await call(`/shared-workbench/parts/${tooMany.data.request.id}`, keeper, 'PATCH', { action: 'reject' })).status, 200);

    const another = await call('/shared-workbench/1/parts', mechanic, 'POST', { item_id: 1, qty: 1 });
    assert.equal((await call(`/shared-workbench/parts/${another.data.request.id}`, keeper, 'PATCH', { action: 'reserve' })).status, 200);
    assert.equal((await call(`/shared-workbench/parts/${another.data.request.id}`, keeper, 'PATCH', { action: 'reject' })).status, 200);
    stock = (await client.query('SELECT qty_on_hand, qty_reserved FROM inventory_items WHERE id = 1')).rows[0];
    assert.deepEqual(stock, { qty_on_hand: 3, qty_reserved: 0 });
    assert.equal((await client.query("SELECT COUNT(*) FROM stock_movements WHERE movement_type = 'RELEASED'")).rows[0].count, '1');
    const foreign = await call('/shared-workbench/2/parts', mechanic, 'POST', { item_id: 1, qty: 1 });
    assert.equal((await call(`/shared-workbench/parts/${foreign.data.request.id}`, keeper, 'PATCH', { action: 'reserve' })).status, 200);
    assert.equal((await call(`/shared-workbench/parts/${foreign.data.request.id}`, keeper, 'PATCH', { action: 'issue', inspection_pin_id: 2 })).status, 409);
    assert.deepEqual((await client.query('SELECT qty_on_hand, qty_reserved FROM inventory_items WHERE id = 1')).rows[0], { qty_on_hand: 3, qty_reserved: 1 });

    const crossTenant = await call('/shared-workbench/3/parts', mechanic, 'POST', { item_id: 1, qty: 1 });
    assert.ok([403, 404].includes(crossTenant.status));
});