const fs = require('fs');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');

const requiredFiles = [
    'migrations/023_full_combined_ecosystem.sql',
    'middleware/domainAccessMiddleware.js',
    'middleware/periodLockGuard.js',
    'utils/fuelAndVoucherRules.js',
    'utils/payrollAndCutoffRules.js',
    'utils/excelPayrollAndQuickBooks.js',
    'routes/bossExecutiveRoutes.js',
    'routes/middlemanAndClientRoutes.js',
    'routes/apFuelVoucherRoutes.js',
    'routes/hrPayrollHandoverRoutes.js',
    'routes/arAndAuditorRoutes.js',
    'routes/payrollExcelAndQuickBooksRoutes.js',
    'routes/periodCloseRoutes.js',
    'routes/customRoleAdminRoutes.js',
    'tests/domainIsolationAndRules.test.js',
    'tests/ecosystemIntegration.test.js',
    'server.js'
];

function runChecks() {
    const missing = [];
    const loadedRouters = [];

    for (const relPath of requiredFiles) {
        const fullPath = path.join(backendRoot, relPath);
        if (!fs.existsSync(fullPath)) {
            missing.push(relPath);
        }
    }

    if (missing.length > 0) {
        console.error('Missing expected ecosystem files:');
        for (const m of missing) {
            console.error(`  - ${m}`);
        }
        process.exitCode = 1;
        return;
    }

    const routerFiles = [
        'routes/bossExecutiveRoutes.js',
        'routes/middlemanAndClientRoutes.js',
        'routes/apFuelVoucherRoutes.js',
        'routes/hrPayrollHandoverRoutes.js',
        'routes/arAndAuditorRoutes.js',
        'routes/payrollExcelAndQuickBooksRoutes.js',
        'routes/periodCloseRoutes.js',
        'routes/customRoleAdminRoutes.js'
    ];

    for (const rPath of routerFiles) {
        const mod = require(path.join(backendRoot, rPath));
        if (typeof mod !== 'function') {
            console.error(`Router export invalid in ${rPath}`);
            process.exitCode = 1;
            return;
        }
        loadedRouters.push(rPath);
    }

    console.log(`All ${requiredFiles.length} ecosystem files present.`);
    console.log(`All ${loadedRouters.length} new route modules loaded cleanly.`);
}

runChecks();