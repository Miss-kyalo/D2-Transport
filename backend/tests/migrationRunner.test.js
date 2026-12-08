const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrations, migrate } = require('../migrate');

function fakePool({ preapplied = new Map() } = {}) {
    const applied = new Map(preapplied);
    const calls = [];
    let released = false;
    let ended = false;
    const client = {
        async query(sql, values = []) {
            calls.push({ sql, values });
            if (sql.includes('SELECT checksum FROM schema_migrations')) {
                const checksum = applied.get(values[0]);
                return checksum === undefined ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{ checksum }] };
            }
            if (sql.includes('INSERT INTO schema_migrations')) {
                applied.set(values[0], values[1]);
            }
            return { rowCount: 0, rows: [] };
        },
        release() { released = true; }
    };
    return {
        applied,
        calls,
        state: () => ({ released, ended }),
        async connect() { return client; },
        async end() { ended = true; }
    };
}

test('every migration file is registered with the runner', () => {
    const migrationDirectory = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(migrationDirectory).filter((file) => file.endsWith('.sql')).sort();
    const registered = migrations.map(([filename]) => filename).sort();
    assert.deepEqual(registered, files);
});

test('migrations are applied once under one advisory lock and checksummed', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRole = process.env.APP_DB_USER;
    const originalPassword = process.env.APP_DB_PASSWORD;
    process.env.NODE_ENV = 'test';
    delete process.env.APP_DB_USER;
    delete process.env.APP_DB_PASSWORD;
    const database = fakePool();
    try {
        await migrate(database);
        assert.equal(database.applied.size, migrations.length);
        assert.equal(database.calls.filter(({ sql }) => sql === 'BEGIN').length, migrations.length);
        assert.equal(database.calls.filter(({ sql }) => sql === 'COMMIT').length, migrations.length);
        assert.equal(database.calls.filter(({ sql }) => sql.includes('pg_advisory_lock(')).length, 1);
        assert.equal(database.calls.filter(({ sql }) => sql.includes('pg_advisory_unlock(')).length, 1);
        assert.deepEqual(database.state(), { released: true, ended: true });

        const secondRun = fakePool({ preapplied: database.applied });
        await migrate(secondRun);
        assert.equal(secondRun.calls.filter(({ sql }) => sql === 'BEGIN').length, 0);
    } finally {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        if (originalRole === undefined) delete process.env.APP_DB_USER;
        else process.env.APP_DB_USER = originalRole;
        if (originalPassword === undefined) delete process.env.APP_DB_PASSWORD;
        else process.env.APP_DB_PASSWORD = originalPassword;
    }
});

test('runner accepts only pinned historical checksums for known applied migrations', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRole = process.env.APP_DB_USER;
    const originalPassword = process.env.APP_DB_PASSWORD;
    process.env.NODE_ENV = 'test';
    delete process.env.APP_DB_USER;
    delete process.env.APP_DB_PASSWORD;
    try {
        const historicalMigrations = [
            ['005_depot_compliance.sql', '2cd5b3d1ded981a0149b76ad90c26e0e61d09427922e4ed3d075683c2a18c975'],
            ['013_fleet_mileage_fuel.sql', 'e6ca279a795427415843a5fae19fcb59321412fabdb4289e023b237bf32ce20e']
        ];
        for (const [filename, historicalChecksum] of historicalMigrations) {
            const database = fakePool({ preapplied: new Map([[filename, historicalChecksum]]) });
            await migrate(database);
            assert.equal(database.applied.get(filename), historicalChecksum);
            assert.ok(database.calls.some(({ sql }) => sql === 'BEGIN'));
        }
    } finally {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        if (originalRole === undefined) delete process.env.APP_DB_USER;
        else process.env.APP_DB_USER = originalRole;
        if (originalPassword === undefined) delete process.env.APP_DB_PASSWORD;
        else process.env.APP_DB_PASSWORD = originalPassword;
    }
});

test('migration runner rejects a changed applied file and releases the lock', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRole = process.env.APP_DB_USER;
    const originalPassword = process.env.APP_DB_PASSWORD;
    process.env.NODE_ENV = 'test';
    delete process.env.APP_DB_USER;
    delete process.env.APP_DB_PASSWORD;
    const database = fakePool({ preapplied: new Map([[migrations[0][0], 'incorrect-checksum']]) });
    try {
        await assert.rejects(migrate(database), /was modified/);
        assert.equal(database.calls.filter(({ sql }) => sql.includes('pg_advisory_unlock(')).length, 1);
        assert.deepEqual(database.state(), { released: true, ended: true });
    } finally {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        if (originalRole === undefined) delete process.env.APP_DB_USER;
        else process.env.APP_DB_USER = originalRole;
        if (originalPassword === undefined) delete process.env.APP_DB_PASSWORD;
        else process.env.APP_DB_PASSWORD = originalPassword;
    }
});
