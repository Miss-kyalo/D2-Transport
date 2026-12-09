const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');

test('gate-out records a complete EIR and inspection, while enforcing release holds', async (t) => {
    const client = await pool.connect();
    const releaseClient = client.release.bind(client);
    client.release = () => {};
    await client.query(`
        CREATE TEMP TABLE users (id integer PRIMARY KEY);
        CREATE TEMP TABLE containers (
            id integer PRIMARY KEY,
            container_number text,
            container_type text,
            principal_name text,
            principal_currency text,
            status text,
            condition_status text,
            cleaning_status text,
            customs_hold boolean,
            kebs_hold boolean,
            kephis_cleared boolean,
            current_trip_id integer,
            gated_out_at timestamp
        );
        CREATE TEMP TABLE container_inspections (
            id serial PRIMARY KEY,
            container_id integer,
            inspection_stage text,
            iicl_damage_codes text,
            condition_status text,
            inspector_id integer,
            notes text
        );
        CREATE TEMP TABLE container_movements (
            id serial PRIMARY KEY,
            container_id integer,
            movement_type text,
            truck_plate text,
            seal_number text,
            eir_reference text,
            notes text,
            recorded_by integer,
            movement_details jsonb
        );
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY,
            tenant_id text,
            delegator_id integer,
            delegatee_id integer,
            scope_type text,
            max_amount_kes numeric(14,2),
            is_active boolean,
            starts_at timestamp,
            ends_at timestamp
        );
        INSERT INTO users VALUES (1);
        INSERT INTO containers VALUES
            (1, 'MSCU5284910', '40FT', 'MSC', 'USD', 'Available', 'Sound', 'Washed_Sanitized', FALSE, FALSE, TRUE, NULL, NULL),
            (2, 'MSCU5284921', '40FT', 'MSC', 'USD', 'Available', 'Sound', 'Washed_Sanitized', TRUE, FALSE, TRUE, NULL, NULL),
            (3, 'MSCU5284932', '40FT', 'MSC', 'USD', 'Available', 'Sound', 'Washed_Sanitized', FALSE, FALSE, TRUE, NULL, NULL);
        ALTER TABLE users ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE containers ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE container_inspections ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE container_movements ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        INSERT INTO containers (
            id, container_number, container_type, principal_name, principal_currency,
            status, condition_status, cleaning_status, customs_hold, kebs_hold,
            kephis_cleared, current_trip_id, gated_out_at, tenant_id
        ) VALUES (
            4, 'MSCU5284999', '40FT', 'MSC', 'USD', 'Available', 'Sound',
            'Washed_Sanitized', FALSE, FALSE, TRUE, NULL, NULL, 'other_tenant'
        );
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
    app.use('/depot', require('../routes/depotRoutes'));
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

    async function gateOut(id, body) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/depot/containers/${id}/gate-out`, {
            method: 'PATCH',
            headers: {
                authorization: `Bearer ${token(1, 'Dispatcher')}`,
                'content-type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
    }

    assert.equal((await gateOut(1, { seal_number: 'SEAL-1' })).status, 400);

    const released = await gateOut(1, {
        truck_plate: 'kda 123a',
        trailer_plate: 'zC 4567',
        transporter_name: 'Carrier Ltd',
        driver_name: 'Driver One',
        driver_id_number: '12345678',
        driver_phone: '+254700000000',
        driver_license: 'DL-1',
        shipper_name: 'Shipper Ltd',
        client_name: 'Consignee Ltd',
        destination: 'Mombasa Port',
        seal_number: 'SEAL-1',
        eir_reference: 'EIR-OUT-001',
        condition_status: 'Sound',
        iicl_damage_codes: 'D1',
        iicl_defect_notes: 'Minor scuff inspected; container sound.',
        notes: 'Seal verified.'
    });
    assert.equal(released.status, 201);
    assert.equal(released.data.eir_receipt.movement_type, 'GATE_OUT');
    assert.equal(released.data.eir_receipt.eir_reference, 'EIR-OUT-001');
    assert.equal(released.data.eir_receipt.truck_plate, 'KDA 123A');
    assert.equal(released.data.eir_receipt.driver.name, 'Driver One');
    assert.equal(released.data.eir_receipt.transporter.trailer_plate, 'zC 4567');
    assert.equal(released.data.eir_receipt.client_shipper.consignee_or_client, 'Consignee Ltd');
    assert.equal(released.data.eir_receipt.destination, 'Mombasa Port');

    const movement = (await client.query(
        "SELECT movement_type, truck_plate, eir_reference, movement_details FROM container_movements WHERE container_id = 1"
    )).rows[0];
    assert.equal(movement.movement_type, 'GATE_OUT');
    assert.equal(movement.truck_plate, 'KDA 123A');
    assert.equal(movement.movement_details.driver_name, 'Driver One');
    assert.equal(movement.movement_details.iicl_damage_codes, 'D1');
    const inspection = (await client.query(
        'SELECT inspection_stage, condition_status, iicl_damage_codes, notes FROM container_inspections WHERE container_id = 1'
    )).rows[0];
    assert.equal(inspection.inspection_stage, 'GATE_OUT');
    assert.equal(inspection.condition_status, 'Sound');
    assert.equal(inspection.iicl_damage_codes, 'D1');
    assert.match(inspection.notes, /Seal verified/);

    const minimumEir = {
        truck_plate: 'KDA 123A',
        transporter_name: 'Carrier Ltd',
        driver_name: 'Driver One',
        destination: 'Mombasa Port'
    };
    const held = await gateOut(2, minimumEir);
    assert.equal(held.status, 400);
    assert.match(held.data.blockers.join(' '), /Customs hold/);
    assert.equal((await client.query('SELECT count(*)::int AS count FROM container_movements WHERE container_id = 2')).rows[0].count, 0);

    const damaged = await gateOut(3, {
        ...minimumEir,
        condition_status: 'Damaged',
        iicl_damage_codes: 'D2',
        iicl_defect_notes: 'Corner post damage.'
    });
    assert.equal(damaged.status, 409);
    assert.equal((await client.query('SELECT status, condition_status FROM containers WHERE id = 3')).rows[0].status, 'Hold');
    assert.equal((await client.query('SELECT count(*)::int AS count FROM container_inspections WHERE container_id = 3')).rows[0].count, 1);
    assert.equal((await client.query('SELECT count(*)::int AS count FROM container_movements WHERE container_id = 3')).rows[0].count, 0);

    const crossTenant = await gateOut(4, minimumEir);
    assert.ok([403, 404].includes(crossTenant.status));
});