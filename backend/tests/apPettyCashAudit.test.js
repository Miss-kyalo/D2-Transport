const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'test-secret-for-isolated-authentication-tests';
const { mockSessions } = require('./helpers/auth');
const pool = require('../config/db');
const { attachDomainContext } = require('../middleware/domainAccessMiddleware');

test('AP petty cash audit enforces roles, eTIMS verification, single AP linking, and tenant isolation', async (t) => {
    const client = await pool.connect();
    const releaseClient = client.release.bind(client);
    client.release = () => {};
    await client.query(`
        CREATE TEMP TABLE users (id integer PRIMARY KEY, name text);
        CREATE TEMP TABLE petty_cash_vouchers (
            id serial PRIMARY KEY, voucher_no varchar(40) UNIQUE, requested_by integer, approved_by integer,
            ap_audited_by integer, status varchar(30), ap_audit_status varchar(25) DEFAULT 'Pending AP Audit',
            ap_audit_notes text, ap_audited_at timestamp, posted_to_ap_bill_id bigint,
            amount_requested numeric(12,2), amount_disbursed numeric(12,2), actual_spent numeric(12,2),
            change_returned numeric(12,2), etims_cu_invoice_no varchar(60), receipt_verified boolean,
            department_source varchar(30), purpose text, items_requested text, items_bought text,
            created_at timestamp DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TEMP TABLE petty_cash_requested_items (
            id serial PRIMARY KEY, voucher_id integer, item_name varchar(140),
            requested_quantity numeric(12,2), expected_unit_price numeric(12,2)
        );
        CREATE TEMP TABLE petty_cash_actual_items (
            id serial PRIMARY KEY, voucher_id integer, requested_item_id integer,
            item_name varchar(140), actual_quantity numeric(12,2), actual_unit_price numeric(12,2),
            supplier_name varchar(140), recorded_by integer
        );
        CREATE TEMP TABLE accounts_payable (
            id bigserial PRIMARY KEY, bill_no varchar(40) UNIQUE, supplier_name varchar(140),
            department_source varchar(30), expense_type varchar(60), etims_invoice_no varchar(60),
            currency varchar(10), bill_amount numeric(14,2), amount_paid numeric(14,2),
            status varchar(25), created_by integer
        );
        CREATE TEMP TABLE ooo_delegations (
            id serial PRIMARY KEY, tenant_id text, delegator_id integer,
            delegatee_id integer, scope_type text, max_amount_kes numeric(14,2),
            is_active boolean, starts_at timestamp, ends_at timestamp
        );
        CREATE TEMP TABLE immutable_audit_logs (
            id bigserial PRIMARY KEY, tenant_id text, actor_id integer,
            actor_roles jsonb, action text, entity_type text,
            entity_id text, reason text, payload jsonb,
            created_at timestamp DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO users (id, name) VALUES (1, 'Requester'), (2, 'Auditor');
        INSERT INTO petty_cash_vouchers
            (id, voucher_no, requested_by, status, amount_requested, amount_disbursed, actual_spent,
             change_returned, etims_cu_invoice_no, receipt_verified, department_source, purpose,
             items_requested, items_bought)
        VALUES
            (1, 'PCV-1', 1, 'Reconciled', 100, 100, 90, 10, 'CU-1', false, 'FLEET_TRANSPORT', 'Repair', 'Part', 'Part'),
            (2, 'PCV-2', 1, 'Reconciled', 100, 100, 90, 10, 'CU-2', true, 'FLEET_TRANSPORT', 'Repair', 'Part', 'Part'),
            (3, 'PCV-3', 1, 'Disbursed', 100, 100, 0, 0, null, false, 'FLEET_TRANSPORT', 'Repair', 'Part', null),
            (4, 'PCV-4', 1, 'Reconciled', 100, 100, 90, 10, 'CU-4', true, 'FLEET_TRANSPORT', 'Tyres', 'Tyres', 'Tyres');
        INSERT INTO petty_cash_requested_items
            (id, voucher_id, item_name, requested_quantity, expected_unit_price)
        VALUES (1, 4, 'Tyre', 2, 500);
        ALTER TABLE users ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE petty_cash_vouchers ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE petty_cash_requested_items ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE petty_cash_actual_items ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
        ALTER TABLE accounts_payable ADD COLUMN tenant_id text NOT NULL DEFAULT 'default_tenant';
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
    app.use('/ap-audit', require('../routes/apPettyCashAuditRoutes'));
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

    async function call(path, role = 'Accounts_Payable', method = 'GET', body, tenantId = 'default_tenant') {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/ap-audit${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token(2, role, role, { tenant_id: tenantId })}`,
                'x-tenant-id': tenantId,
                'content-type': 'application/json'
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
    }

    assert.equal((await call('/reconciled-petty-cash', 'FleetManager')).status, 403);
    assert.equal((await call('/reconciled-petty-cash?audit_status=unknown')).status, 400);
    assert.equal((await call('/reconciled-petty-cash?page=0')).status, 400);
    const listing = await call('/reconciled-petty-cash');
    assert.equal(listing.status, 200);
    assert.equal(listing.data.total, 3);

    const otherTenantListing = await call('/reconciled-petty-cash', 'Accounts_Payable', 'GET', undefined, 'other_tenant');
    assert.equal(otherTenantListing.status, 200);
    assert.equal(otherTenantListing.data.total, 0);

    assert.equal((await call('/reconciled-petty-cash/1/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Discrepancy Flagged'
    })).status, 400);
    assert.equal((await call('/reconciled-petty-cash/1/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Audit Passed'
    })).status, 400);
    assert.equal((await call('/reconciled-petty-cash/3/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Audit Passed'
    })).status, 409);

    const plannedItem = listing.data.vouchers.find((voucher) => voucher.id === 4).requested_purchase_items[0];
    assert.equal((await call('/reconciled-petty-cash/4/actual-items', 'FleetManager', 'PUT', {
        items: []
    })).status, 403);
    assert.equal((await call('/reconciled-petty-cash/4/actual-items', 'Accounts_Payable', 'PUT', {
        items: [{
            requested_item_id: plannedItem.id,
            item_name: 'Tyre',
            actual_quantity: 1,
            actual_unit_price: 500,
            supplier_name: 'Tyre Vendor'
        }]
    })).status, 200);
    const blockedPass = await call('/reconciled-petty-cash/4/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Audit Passed'
    });
    assert.equal(blockedPass.status, 409);
    assert.equal(blockedPass.data.discrepancies[0].type, 'quantity');
    assert.equal((await call('/reconciled-petty-cash/4/actual-items', 'Accounts_Payable', 'PUT', {
        items: [{
            requested_item_id: plannedItem.id,
            item_name: 'Tyre',
            actual_quantity: 2,
            actual_unit_price: 500,
            supplier_name: 'Tyre Vendor'
        }]
    })).status, 200);
    assert.equal((await call('/reconciled-petty-cash/4/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Audit Passed'
    })).status, 200);

    assert.equal((await call('/reconciled-petty-cash/2/review', 'Accounts_Payable', 'PATCH', {
        ap_audit_status: 'Audit Passed',
        ap_audit_notes: 'Receipt verified'
    })).status, 200);

    const linkPath = '/reconciled-petty-cash/2/link-ap-bill';
    assert.equal((await call(linkPath, 'Accounts_Payable', 'POST', {
        supplier_name: 'Parts Vendor',
        expense_type: 'Unsupported'
    })).status, 400);
    const linked = await call(linkPath, 'Accounts_Payable', 'POST', { supplier_name: 'Parts Vendor' });
    assert.equal(linked.status, 201);
    assert.match(linked.data.message, /PC-PCV-2/);
    assert.equal((await call(linkPath, 'Accounts_Payable', 'POST', { supplier_name: 'Parts Vendor' })).status, 409);

    const bills = await client.query('SELECT bill_no, status, bill_amount, amount_paid FROM accounts_payable');
    assert.deepEqual(bills.rows, [{
        bill_no: 'PC-PCV-2',
        status: 'Paid',
        bill_amount: '90.00',
        amount_paid: '90.00'
    }]);
});