require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { createHash } = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const pool = require('./config/db');

const migrations = [
    ['001_phase1_init.sql', 'Base schema'],
    ['005_depot_compliance.sql', 'Depot compliance'],
    ['006_garage.sql', 'Garage'],
    ['002_purchase_approvals_store_advisor_lifespan.sql', 'Purchase approvals, store advisor, and vehicle lifespan'],
    ['007_mpesa_payments.sql', 'M-Pesa payments'],
    ['008_idempotency.sql', 'Garage idempotency'],
    ['009_hr_payroll_qr_audit.sql', 'HR payroll audit and QR verification'],
    ['010_shared_workbench.sql', 'Shared workbench parts requests'],
    ['011_inventory_finance.sql', 'Inventory and finance'],
    ['004-ap-petty-cash-audit.sql', 'Accounts payable petty cash audit'],
    ['003-3d-core-return-float-wallet.sql', 'Garage core returns and fleet float wallet'],
    ['012_driver_alerts_boss.sql', 'Driver alerts and Boss role'],
    ['013_fleet_mileage_fuel.sql', 'Fleet mileage and fuel records'],
    ['014_control_bank_ledger.sql', 'Control bank ledger'],
    ['015_login_throttle.sql', 'Login throttling'],
    ['016_auth_sessions.sql', 'Revocable authentication sessions'],
    ['017_email_mfa.sql', 'Email MFA challenges'],
    ['018_workbench_issue_cost.sql', 'Workbench issued parts costs'],
    ['019-socials-audit.sql', 'Socials and audit workflows'],
    ['020_garage_issue_inspection_validation.sql', 'Garage 3D inspection linked parts issues'],
    ['021_petty_cash_purchase_line_items.sql', 'Petty cash planned versus actual purchase items'],
    ['022_depot_gate_movement_eir.sql', 'Depot gate movement EIR details'],
    ['023_ecosystem_extensions.sql', 'Ecosystem tenant roles and operational extensions'],
    ['024_indexes_and_close_checks.sql', 'Ecosystem indexes and close checks'],
    ['023_full_combined_ecosystem.sql', 'Combined ecosystem roles, tenant fields, tables, and indexes'],
    ['025_trip_incident_tenant_isolation.sql', 'Tenant isolation for trip legs and incidents'],
    ['026_operational_tenant_alignment.sql', 'Tenant alignment and audit-log immutability'],
    ['027_two_factor_auth.sql', 'Two-factor authentication'],
    ['030_fuel_statements_reconciliation.sql', 'Fuel statements and AI reconciliation'],
    ['030_fuel_statements_reconciliation.sql', 'Fuel statements and AI reconciliation']
];

const knownHistoricalChecksumDrift = new Map([
    ['002_purchase_approvals_store_advisor_lifespan.sql', ['7d6f57b854255abb2c2bbbffc4da177b647d1b13b98cec677342f3ed66d19f11', '8a03473654f83c06a4558a6e5a41264bce650e623ea9fa52c3c76ddead80642b']],
    ['004-ap-petty-cash-audit.sql', ['98df5b06dd70d4e0068d3033f9d67f109036d482a98c6c0383c35a0817e33b43', 'b42a32503f68e955cab9de535d23c07acd528af6c780be56be9f58b6baf156d2']],
    ['005_depot_compliance.sql', ['2cd5b3d1ded981a0149b76ad90c26e0e61d09427922e4ed3d075683c2a18c975', '895b10dc611e01e986a08837c5cd0dd78c067911c7194a80fb53ecc66dbf3b05']],
    ['006_garage.sql', ['bdabfa87038a33eae9bc438d327d4f83d32e5b417906fd4406a69bb1badc0f96', '7e98131fce46b702b7dd8ca88f565f69941ee78d356ada20b8a918eba8795cbf']],
    ['007_mpesa_payments.sql', ['3cfcd37f315398cef29c4ed10a6ee675eee940c300ef07d38ba3c2e97cd44db7', '1a4796e40645ba6cb65e76f9d0d3c471642412fe34ed1589fde32d08ae9e6d69']],
    ['008_idempotency.sql', ['af3331139db909134f315ee5a9fbe011868ab7e328ce7133c1e8f4e8e876db63', '54039b8c1d0858a6acb0c92e9708db4af2a457ba5f28ddeb65f8239502806180']],
    ['009_hr_payroll_qr_audit.sql', ['474782af56f7f1c6874dd27a8189b5374a41391d28692a9a635eb91987c287ec', '35f9c06db51ba886bc00b80361b5049b557289ae3495f42294a3ca0396b8da5e']],
    ['010_shared_workbench.sql', ['aff015f7fa4082651932d1676e55c6c7bec3922e6b02d141ac00b7942f507c72', 'd84e1f4a99db91e2f157640bc7a9ada19b9f051b02c97634f28f4ef9ba8a2913']],
    ['011_inventory_finance.sql', ['9dcf6ebe5b665420b335d259facca1a4b836c1ae7c7131eea5ec16698298c002', 'a71faa88918247abaf195b02d01cf61b88172d37f1c724dbf1145f565684c225']],
    ['012_driver_alerts_boss.sql', ['a0d534432017b69a5e60bd12922090e8156ffd7feb21d7e5104b15f637a6b09c', '23e0ab39be11d1838f7b2cb2ef204f5288ec06dfa3769e6a73551ddf24e836a4']],
    ['013_fleet_mileage_fuel.sql', ['e6ca279a795427415843a5fae19fcb59321412fabdb4289e023b237bf32ce20e', 'a87d6f7e0bad804b483341d865d95d15d67646cabb212d3283a9540106d21b87']],
    ['014_control_bank_ledger.sql', ['4da71ac21f478c36b9ef9ae3ebb0d80da8941e35b2f16a179da9993dc4732bbe', '6f55a3c59ac81d775d19caf0af9e44ff2285a4666c0c1d8b582500590ba9dda3']],
    ['015_login_throttle.sql', ['54460ef523d5990938ed396833b0db8b0e12c73e6a61d5ead3932303e7ebc6ce', '1c4290ad1e6e70045f083db4be7b68d19b564e81b30f9f40f379063a17a0df97']],
    ['016_auth_sessions.sql', ['67deef8f0996a0cdb9ca81f56c21c08613ef655241852d9135392707fd38f187', '19fe797ae0037ebedb6a0d867f62d5e8c30dd01b17070fb394e05eba2b265356']],
    ['017_email_mfa.sql', ['5405f6cefe2346ef7712cc68f4bdab2703a41ce30fb08902d1df25eceb2301ce', '6c4c5a688b3e8abdcb5de37d9f6e5a1f39c2b9bac8244de6fc338b52455c5a21']],
    ['018_workbench_issue_cost.sql', ['0d8c7b6eb886394425399dccbfeb609c49cc4e71c354771b1e60457d81f19b65', '270f7ad2fbe25c590bc7f7f3e1d74ff7be73901cad27b1060895026e572aa3d0']],
    ['020_garage_issue_inspection_validation.sql', ['3de6ffab026343435960a1deefc427c775c21922e66621b353d1d534a32cb6f9', 'c74d228b2088301e387ec4e8a0a170799d6b981b77e3981faf835030770bd539']],
    ['021_petty_cash_purchase_line_items.sql', ['3b93b25101127cfd6a8a405296893ea703a022fd22aa1e6651a0395c692b0497', '54ac112eea30473a93dc201b2cb46d43d13fd0ff21f10850c800047a4e287e1a']],
    ['022_depot_gate_movement_eir.sql', ['40a13b12dcce88ff175e5636b512f48b991dd9ca61582432e7764b44897ebde1', '5874199f201355d6d1050bf77e8d936f789fb65507a89d872a557bec8e70c7a9']],
    ['023_ecosystem_extensions.sql', ['cd4d42cbfbd7d8768ac432186bc3b1261eea4e4cbc84a6e86b7751339f596c94', 'a17695be3912634342bcddefcc8d87734cc488be3dc9850bc72cf9580bde56e8']],
    ['023_full_combined_ecosystem.sql', ['5c32a4bca4e86d6a1a25de35a90c23f71af25732097a6d0e702c9adf505b98c3', '2c7a46d2bd9c58a62131bfbaf3ba070d9f6327282cb0f01c733dfa9e135cbf89']],
    ['024_indexes_and_close_checks.sql', ['c001c5182dedf7e440c49c6f02a6a8cb49fd56b97a14d9c486249af15eeaff72', 'af2f0f92e7170d9e72ded6a44d35f661d2f542b1d01ff7e8a038341f2764f0f2']]
]);

function quoteIdentifier(value) {
    return `"${value.replaceAll('"', '""')}"`;
}

async function provisionRuntimeRole(client) {
    const roleName = process.env.APP_DB_USER;
    const password = process.env.APP_DB_PASSWORD;
    if (!roleName || !password) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('APP_DB_USER and APP_DB_PASSWORD must be configured in production.');
        }
        return;
    }
    const minimumPasswordLength = process.env.NODE_ENV === 'production' ? 32 : 16;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(roleName) || password.length < minimumPasswordLength) {
        throw new Error(`APP_DB_USER must be a valid PostgreSQL role name and APP_DB_PASSWORD must be at least ${minimumPasswordLength} characters.`);
    }

    const { rows: [databaseIdentity] } = await client.query(
        `SELECT current_user, current_database(), format(
            CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)
                 THEN 'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L'
                 ELSE 'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L'
            END, $1, $2) AS role_statement`,
        [roleName, password]
    );
    if (databaseIdentity.current_user === roleName) {
        throw new Error('The application runtime role must be distinct from the migration role.');
    }

    await client.query(databaseIdentity.role_statement);
    const role = quoteIdentifier(roleName);
    const migrator = quoteIdentifier(databaseIdentity.current_user);
    const database = quoteIdentifier(databaseIdentity.current_database);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await client.query(`REVOKE UPDATE, DELETE ON TABLE immutable_audit_logs FROM ${role}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    await client.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA public
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`
    );
    await client.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA public
         GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${role}`
    );
    console.log(`Runtime database role ${roleName} provisioned with application data privileges.`);
}

async function migrate(databasePool = pool) {
    const client = await databasePool.connect();
    let locked = false;
    try {
        await client.query('SELECT pg_advisory_lock($1)', [724105918]);
        locked = true;
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                filename TEXT PRIMARY KEY,
                checksum TEXT NOT NULL,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);

        const acceptedHistoricalDrift = [];
        for (const [filename, name] of migrations) {
            const sql = await fs.readFile(path.join(__dirname, 'migrations', filename), 'utf8');
            const checksum = createHash('sha256').update(sql).digest('hex');
            const alreadyApplied = await client.query(
                'SELECT checksum FROM schema_migrations WHERE filename = $1',
                [filename]
            );
            if (alreadyApplied.rowCount) {
                if (alreadyApplied.rows[0].checksum !== checksum) {
                    const knownDrift = knownHistoricalChecksumDrift.get(filename);
                    if (
                        !knownDrift ||
                        alreadyApplied.rows[0].checksum !== knownDrift[0] ||
                        checksum !== knownDrift[1]
                    ) {
                        throw new Error(`Applied migration ${filename} was modified; add a new migration instead.`);
                    }
                    acceptedHistoricalDrift.push(filename);
                }
                continue;
            }

            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query(
                    'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
                    [filename, checksum]
                );
                await client.query('COMMIT');
                console.log(`${name} migration applied.`);
            } catch (error) {
                await client.query('ROLLBACK');
                throw error;
            }
        }
        if (acceptedHistoricalDrift.length) {
            console.warn(`Accepted pinned historical checksum differences: ${acceptedHistoricalDrift.join(', ')}`);
        }
        await provisionRuntimeRole(client);
    } finally {
        if (locked) {
            try {
                await client.query('SELECT pg_advisory_unlock($1)', [724105918]);
            } catch (error) {
                console.error('Failed to release migration lock:', error);
            }
        }
        client.release();
        await databasePool.end();
    }
}

if (require.main === module) {
    migrate().catch((err) => {
        console.error('Database migrations failed:', err.message);
        process.exitCode = 1;
    });
}

module.exports = { migrations, migrate, provisionRuntimeRole };