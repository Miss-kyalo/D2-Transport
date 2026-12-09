const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');

test('garage pin image upload validates ownership and serves the private attached image', async (t) => {
    const client = await pool.connect();
    const releaseClient = client.release.bind(client);
    client.release = () => {};
    await client.query(`
        CREATE TEMP TABLE inspection_pins_3d (
            id integer PRIMARY KEY, job_card_id integer, media_url text
        );
        CREATE TEMP TABLE employee_documents (user_id integer, file_url text);
        CREATE TEMP TABLE truck_compliance_docs (cloud_file_url text);
        CREATE TEMP TABLE trips (driver_id integer, delivery_note_url text);
        CREATE TEMP TABLE depot_licenses (document_url text);
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY, tenant_id text, delegator_id integer,
            delegatee_id integer, scope_type text, max_amount_kes numeric(14,2),
            is_active boolean, starts_at timestamp, ends_at timestamp
        );
        CREATE TEMP TABLE immutable_audit_logs (
            id bigserial PRIMARY KEY, tenant_id text, actor_id integer,
            actor_roles jsonb, action text, entity_type text,
            entity_id text, reason text, payload jsonb,
            created_at timestamptz DEFAULT now()
        );
        INSERT INTO inspection_pins_3d (id, job_card_id) VALUES (10, 4);
        ALTER TABLE inspection_pins_3d ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE employee_documents ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE truck_compliance_docs ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE trips ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE depot_licenses ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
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
    app.use('/uploads', require('../routes/privateUploadRoutes'));
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    let uploadedFile;
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        if (uploadedFile) await fs.unlink(uploadedFile).catch(() => {});
        pool.query = originalQuery;
        pool.connect = originalConnect;
        releaseClient();
        await pool.end();
    });

    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    async function upload(jobCardId, pinId, role, file) {
        const formData = new FormData();
        formData.append('image', file, 'diagnostic.png');
        return fetch(`${baseUrl}/garage/job-cards/${jobCardId}/pins/${pinId}/image`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token(2, role)}` },
            body: formData
        });
    }

    const invalidPin = await upload(4, 99, 'Mechanic', new Blob(['image'], { type: 'image/png' }));
    assert.equal(invalidPin.status, 404);
    const forbidden = await upload(4, 10, 'Storekeeper', new Blob(['image'], { type: 'image/png' }));
    assert.equal(forbidden.status, 403);
    const invalidType = await upload(4, 10, 'Mechanic', new Blob(['not an image'], { type: 'text/plain' }));
    assert.equal(invalidType.status, 400);

    const uploaded = await upload(4, 10, 'Mechanic', new Blob(['png image test data'], { type: 'image/png' }));
    assert.equal(uploaded.status, 201);
    const result = await uploaded.json();
    assert.match(result.pin.media_url, /^\/uploads\/garage\/[0-9a-f-]+\.png$/);
    const filename = path.basename(result.pin.media_url);
    const tenantPath = path.join(__dirname, '..', 'uploads', 'garage', 'default_tenant', filename);
    const flatPath = path.join(__dirname, '..', 'uploads', 'garage', filename);
    uploadedFile = await fs.access(tenantPath).then(() => tenantPath).catch(() => flatPath);
    assert.equal(await fs.readFile(uploadedFile, 'utf8'), 'png image test data');

    const imageDownload = await fetch(`${baseUrl}${result.pin.media_url}`, {
        headers: { authorization: `Bearer ${token(2, 'Mechanic')}` }
    });
    assert.equal(imageDownload.status, 200);
    assert.equal(await imageDownload.text(), 'png image test data');
    const deniedDownload = await fetch(`${baseUrl}${result.pin.media_url}`, {
        headers: { authorization: `Bearer ${token(2, 'FleetManager')}` }
    });
    assert.equal(deniedDownload.status, 404);
});