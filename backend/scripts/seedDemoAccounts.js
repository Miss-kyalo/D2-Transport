const bcrypt = require('bcrypt');
const pool = require('../config/db');
const { writeAuditLog } = require('../middleware/domainAccessMiddleware');

const TENANT_ID = process.env.DEMO_TENANT_ID || process.env.TEST_TENANT_ID || 'default_tenant';

const demoAccounts = [
    { username: 'demo_admin', role: 'Admin' },
    { username: 'demo_hr', role: 'HR' },
    { username: 'demo_accounts_payable', role: 'Accounts_Payable' },
    { username: 'demo_accounts_receivable', role: 'Accounts_Receivable' },
    { username: 'demo_payroll_accountant', role: 'PayrollAccountant' },
    { username: 'demo_boss', role: 'Boss' },
    { username: 'demo_dispatcher', role: 'Dispatcher' },
    { username: 'demo_fleet_manager', role: 'FleetManager' },
    { username: 'demo_mechanic', role: 'Mechanic' },
    { username: 'demo_storekeeper', role: 'Storekeeper' },
    { username: 'demo_driver', role: 'Driver' },
    { username: 'demo_manufacturer', role: 'Manufacturer', companyName: 'Difan Demo Manufacturer' },
    { username: 'demo_client', role: 'Client', companyName: 'Difan Demo Client' },
    { username: 'demo_spot_client', role: 'SpotClient', companyName: 'Difan Demo Spot Client' }
];

async function seedDemoAccounts() {
    const password = process.env.DEMO_ACCOUNT_PASSWORD;
    if (!password || password.length < 12) {
        throw new Error('Set DEMO_ACCOUNT_PASSWORD to a password of at least 12 characters.');
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        for (const account of demoAccounts) {
            const email = `${account.username}@demo.d2transport.local`;
            const result = await client.query(
                `INSERT INTO users (
                    tenant_id, username, email, password_hash, role, company_name, onboarding_status
                ) VALUES ($1, $2, $3, $4, $5, $6, 'Active')
                ON CONFLICT (username) DO UPDATE SET
                    tenant_id = EXCLUDED.tenant_id,
                    password_hash = EXCLUDED.password_hash,
                    role = EXCLUDED.role,
                    company_name = EXCLUDED.company_name,
                    phone_number = NULL,
                    onboarding_status = 'Active'
                WHERE users.email = EXCLUDED.email
                RETURNING id, username, role`,
                [
                    TENANT_ID,
                    account.username,
                    email,
                    passwordHash,
                    account.role,
                    account.companyName || 'Difan Demo Logistics'
                ]
            );

            if (result.rowCount !== 1) {
                throw new Error(`Cannot seed ${account.username}: that username is already in use.`);
            }
        }

        await writeAuditLog(client, {
            tenantId: TENANT_ID,
            actorId: null,
            actorRoles: ['SystemScript'],
            action: 'DEMO_ACCOUNTS_SEEDED',
            entityType: 'users',
            entityId: TENANT_ID,
            reason: `Seeded ${demoAccounts.length} demo accounts for tenant ${TENANT_ID}`,
            payload: {
                tenant_id: TENANT_ID,
                count: demoAccounts.length,
                accounts: demoAccounts.map((a) => ({ username: a.username, role: a.role }))
            }
        });

        await client.query('COMMIT');
        console.log(`Seeded ${demoAccounts.length} demo accounts for tenant ${TENANT_ID}. All use the supplied DEMO_ACCOUNT_PASSWORD.`);
        for (const account of demoAccounts) {
            console.log(`${account.username} (${account.role})`);
        }
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
        await pool.end();
    }
}

seedDemoAccounts().catch((error) => {
    console.error('Demo account seeding failed:', error.message);
    process.exitCode = 1;
});