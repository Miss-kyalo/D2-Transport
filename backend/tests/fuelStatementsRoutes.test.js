const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const fuelStatementRoutes = require('../routes/fuelStatementRoutes');

async function startServer(t, app) {
    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('enforces RBAC on fuel statement export and import', async (t) => {
    const app = express();
    app.use((req, _res, next) => {
        req.user = { id: 1, role: 'Driver', tenant_id: 'tenant-a' };
        req.userRoles = ['Driver'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/fuel-statements', fuelStatementRoutes);
    const baseUrl = await startServer(t, app);

    const res = await fetch(`${baseUrl}/fuel-statements/export`);
    assert.equal(res.status, 403);
});

test('exports and imports fuel statements within tenant transaction', async (t) => {
    const originalQuery = pool.query;
    const originalConnect = pool.connect;
    const txCalls = [];

    pool.query = async () => ({
        rows: [
            {
                id: 1,
                statement_ref: 'FST-001',
                fuel_date: '2026-03-01',
                truck_plate: 'KAA 123A',
                driver_name: 'Driver One',
                lpo_number: 'LPO-10',
                distance_km: 500,
                lpo_liters: 390,
                actual_liters_taken: 390,
                lpo_total_cost_kes: 76000,
                invoice_amount_kes: 76000,
                benchmark_rate_l_per_km: 0.78
            }
        ]
    });

    pool.connect = async () => ({
        async query(sql, params = []) {
            txCalls.push({ sql: sql.trim(), params });
            return { rows: [] };
        },
        release() {}
    });

    t.after(() => {
        pool.query = originalQuery;
        pool.connect = originalConnect;
    });

    const app = express();
    app.use((req, _res, next) => {
        req.user = { id: 9, role: 'Accounts_Payable', tenant_id: 'tenant-a' };
        req.userRoles = ['Accounts_Payable'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/fuel-statements', fuelStatementRoutes);
    const baseUrl = await startServer(t, app);

    const exported = await fetch(`${baseUrl}/fuel-statements/export`);
    assert.equal(exported.status, 200);
    const bytes = Buffer.from(await exported.arrayBuffer());

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes);
    assert.equal(wb.getWorksheet('FuelStatements').rowCount, 2);

    const form = new FormData();
    form.append('workbook', new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'fuel.xlsx');

    const imported = await fetch(`${baseUrl}/fuel-statements/import`, {
        method: 'POST',
        body: form
    });
    assert.equal(imported.status, 201);
    assert.equal((await imported.json()).count, 1);
    assert.ok(txCalls.some((c) => c.sql === 'BEGIN'));
    assert.ok(txCalls.some((c) => c.sql.includes('INSERT INTO fuel_statements') && c.params[0] === 'tenant-a'));
    assert.ok(txCalls.some((c) => c.sql === 'COMMIT'));
});

test('runs ai-reconcile and returns human confirmation flag', async (t) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id: 9, role: 'Accounts_Payable', tenant_id: 'tenant-a' };
        req.userRoles = ['Accounts_Payable'];
        req.tenantId = 'tenant-a';
        next();
    });
    app.use('/fuel-statements', fuelStatementRoutes);
    const baseUrl = await startServer(t, app);

    const res = await fetch(`${baseUrl}/fuel-statements/ai-reconcile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            rows: [
                {
                    row: 2,
                    statement_ref: 'FST-003',
                    fuel_date: '2026-03-04',
                    truck_plate: 'KCC 789C',
                    driver_name: 'Driver Three',
                    lpo_number: '',
                    distance_km: 500,
                    lpo_liters: 390,
                    actual_liters_taken: 392,
                    lpo_total_cost_kes: 76000,
                    invoice_amount_kes: 76000
                }
            ]
        })
    });

    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.requires_human_confirmation, true);
    assert.equal(payload.rows.length, 1);
});