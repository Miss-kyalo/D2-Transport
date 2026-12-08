const BASE_URL = process.env.API_BASE_URL || 'http://localhost:5000';
const TOKEN = process.env.TEST_BEARER_TOKEN || '';

const endpoints = [
    '/health',
    '/api/boss-executive/executive-health',
    '/api/portal/client/fleet',
    '/api/portal/middleman/workspace',
    '/api/finance/ar/overview',
    '/api/finance/audit/summary',
    '/api/close/period-close',
    '/api/admin/access/roles'
];

async function runSmokeCheck() {
    if (!TOKEN) {
        console.error('TEST_BEARER_TOKEN is required for authenticated route checks.');
        process.exitCode = 1;
        return;
    }

    let failures = 0;

    for (const route of endpoints) {
        const headers = route === '/health' ? {} : { Authorization: `Bearer ${TOKEN}` };

        try {
            const res = await fetch(`${BASE_URL}${route}`, { headers });
            console.log(`${res.status} ${route}`);
            if (!res.ok) {
                failures += 1;
            }
        } catch (err) {
            failures += 1;
            console.error(`ERR ${route} -> ${err.message}`);
        }
    }

    if (failures > 0) {
        process.exitCode = 1;
    }
}

runSmokeCheck();