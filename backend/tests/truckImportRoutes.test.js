const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { mockSessions } = require('./helpers/auth');
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';

test('import requires fleet access and rejects existing plates without inserting', async (t) => {
    const originalConnect = pool.connect;
    const originalQuery = pool.query;
    const createToken = mockSessions();
    const queries = [];
    let existingPlates = [{ plate: 'KAA 123A' }];
    pool.query = async (sql, values) => {
        if (sql.includes('FROM ooo_delegations')) return { rows: [], rowCount: 0 };
        return originalQuery.call(pool, sql, values);
    };
    pool.connect = async () => ({
        async query(sql, values = []) {
            queries.push({ sql, values });
            if (sql.startsWith('SELECT UPPER')) return { rows: existingPlates };
            return { rows: [] };
        },
        release() {}
    });
    const app = express();
    app.use(require('../middleware/authMiddleware').verifyToken);
    app.use(attachDomainContext);
    app.use('/trucks', require('../routes/truckRoutes'));
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(async () => {
        pool.connect = originalConnect;
        pool.query = originalQuery;
        await new Promise((resolve) => server.close(resolve));
        await pool.end();
    });

    async function makeUpload(rows) {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Trucks');
        sheet.addRow(['plate_number', 'model', 'capacity_tons']);
        for (const row of rows) sheet.addRow(row);
        const bytes = await workbook.xlsx.writeBuffer();
        const form = new FormData();
        form.append('workbook', new Blob([bytes]), 'trucks.xlsx');
        return form;
    }

    const url = `http://127.0.0.1:${server.address().port}/trucks/import`;
    const token = (role) => createToken(1, role);
    const singleRow = [['KAA 123A', 'Truck', 30]];

    const forbidden = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token('Driver')}` }, body: await makeUpload(singleRow) });
    assert.equal(forbidden.status, 403);
    assert.deepEqual(queries, []);

    const duplicate = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token('Admin')}` }, body: await makeUpload(singleRow) });
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json()).errors[0], /Row 2.*already exists/);
    assert.ok(queries.some(({ sql }) => sql === 'ROLLBACK'));
    assert.ok(!queries.some(({ sql }) => sql.includes('INSERT INTO trucks')));

    queries.length = 0;
    existingPlates = [];
    const inFileDuplicate = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token('FleetManager')}` },
        body: await makeUpload([
            ['KAA 123A', 'Truck', 30],
            ['kaa 123a', 'Truck', 30]
        ])
    });
    assert.equal(inFileDuplicate.status, 409);
    assert.ok(!queries.some(({ sql }) => sql.includes('INSERT INTO trucks')));

    queries.length = 0;
    existingPlates = [];
    const success = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token('FleetManager')}` }, body: await makeUpload(singleRow) });
    assert.equal(success.status, 201);
    assert.equal((await success.json()).count, 1);
    const insertCall = queries.find(({ sql }) => sql.includes('INSERT INTO trucks'));
    assert.ok(insertCall);
    assert.ok(insertCall.values.includes('default_tenant'));
    assert.ok(queries.some(({ sql }) => sql === 'COMMIT'));
});