const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
require('./config/jwtSecret')();
if (process.env.EMAIL_MFA_ENABLED && !['true', 'false'].includes(process.env.EMAIL_MFA_ENABLED)) {
    throw new Error('EMAIL_MFA_ENABLED must be true or false.');
}
if (process.env.SMS_MFA_ENABLED && !['true', 'false'].includes(process.env.SMS_MFA_ENABLED)) {
    throw new Error('SMS_MFA_ENABLED must be true or false.');
}

const authRoutes = require('./routes/authRoutes');
const hrRoutes = require('./routes/hrRoutes');
const hrPayrollRoutes = require('./routes/hrpayrollRoutes');
const truckRoutes = require('./routes/truckRoutes');
const tripRoutes = require('./routes/tripRoutes');
const payrollRoutes = require('./routes/payrollRoutes');
const depotRoutes = require('./routes/depotRoutes');
const garageRoutes = require('./routes/garageRoutes');
const sharedWorkbenchRoutes = require('./routes/sharedWorkbenchRoutes');
const legacyGarageRoutes = require('./routes/legacyGarageRoutes');
const preArrivalRoutes = require('./routes/preArrivalRoutes');
const fleetControlRoutes = require('./routes/fleetControlRoutes');
const controlFinanceRoutes = require('./routes/controlFinanceRoutes');
const inventoryFinanceRoutes = require('./routes/inventoryFinanceRoutes');
const privateUploadRoutes = require('./routes/privateUploadRoutes');
const aiRoutes = require('./routes/aiRoutes');
const aiReconciliationRoutes = require('./routes/aiReconciliationRoutes');
const bossAdvisorLifespanRoutes = require('./routes/bossAdvisorLifespanRoutes');
const apPettyCashAuditRoutes = require('./routes/apPettyCashAuditRoutes');
const socialsAuditRoutes = require('./routes/socialsAuditRoutes');

const bossExecutiveRoutes = require('./routes/bossExecutiveRoutes');
const middlemanAndClientRoutes = require('./routes/middlemanAndClientRoutes');
const apFuelVoucherRoutes = require('./routes/apFuelVoucherRoutes');
const fuelStatementRoutes = require('./routes/fuelStatementRoutes');
const hrPayrollHandoverRoutes = require('./routes/hrPayrollHandoverRoutes');
const arAndAuditorRoutes = require('./routes/arAndAuditorRoutes');
const payrollExcelAndQuickBooksRoutes = require('./routes/payrollExcelAndQuickBooksRoutes');
const periodCloseRoutes = require('./routes/periodCloseRoutes');
const customRoleAdminRoutes = require('./routes/customRoleAdminRoutes');

const { authMiddleware, requireRole } = require('./middleware/authMiddleware');
const createAuthExceptPaths = require('./middleware/authExceptPaths');
const {
    attachDomainContext,
    enforceReadOnlyAuditor,
    enforceGarageIsolatedLogin
} = require('./middleware/domainAccessMiddleware');
const {
    blockLockedPeriodMutations,
    resolveFuelStatementPeriodMonth
} = require('./middleware/periodLockGuard');
const { createReconciliationAiAssistFn } = require('./utils/reconciliationAiAdapter');
const pool = require('./config/db');
const { createCorsMiddleware } = require('./config/corsPolicy');

function resolveTenant(req) {
    return req?.tenantId || req?.user?.tenant_id || req?.headers?.['x-tenant-id'] || 'default_tenant';
}

async function resolvePettyCashVoucherPeriod(req) {
    const pathname = (req.originalUrl || '').split('?')[0];
    if (req.method === 'POST' && pathname === '/api/control/petty-cash') {
        const result = await pool.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS period_month`);
        return result.rows[0]?.period_month || null;
    }

    const match = pathname.match(
        /\/(?:petty-cash|reconciled-petty-cash)\/(\d+)(?:\/|$)/
    );
    if (!match) return null;

    const result = await pool.query(
        `SELECT TO_CHAR(created_at, 'YYYY-MM') AS period_month
         FROM petty_cash_vouchers
         WHERE id = $1 AND tenant_id = $2`,
        [match[1], resolveTenant(req)]
    );
    return result.rows[0]?.period_month || null;
}

const app = express();
app.locals.reconciliationAiAssistFn = createReconciliationAiAssistFn();

const authenticateTripRoutes = createAuthExceptPaths(authMiddleware, [
    /^\/api\/trips\/public\/track\/DFL-[0-9A-F]{6,32}$/i
]);
const authenticateSocialRoutes = createAuthExceptPaths(authMiddleware, [
    /^\/api\/audit-socials\/public-reviews$/
]);
const authenticateWorkspaceRoutes = createAuthExceptPaths(authMiddleware, [
    /^\/api\/workspace\/garage\/handover\/qr\/[a-f0-9]{20}\/client-choice$/
]);
app.disable('x-powered-by');
if (process.env.TRUST_PROXY_CIDRS) {
    const trustedProxies = process.env.TRUST_PROXY_CIDRS.split(',').map((entry) => entry.trim()).filter(Boolean);
    if (trustedProxies.length === 0) throw new Error('TRUST_PROXY_CIDRS must contain at least one address or CIDR.');
    app.set('trust proxy', trustedProxies);
}
app.use(helmet({ contentSecurityPolicy: false, frameguard: { action: 'deny' } }));
app.use(createCorsMiddleware());
app.use(
    '/api/garage/ai',
    authMiddleware,
    requireRole('Admin', 'Mechanic'),
    attachDomainContext,
    enforceReadOnlyAuditor,
    express.json({ limit: '10mb' }),
    aiRoutes
);
app.use(express.json());

app.get('/health', async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok' });
    } catch (error) {
        console.error('Health check failed:', error);
        res.status(503).json({ status: 'unavailable' });
    }
});
app.use('/uploads', privateUploadRoutes);

// Existing Routes
app.use('/api/auth', authRoutes);
app.use('/api/hr', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), hrRoutes);
app.use('/api/hr', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), hrPayrollRoutes);
app.use('/api/trucks', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, truckRoutes);
app.use('/api/trips', authenticateTripRoutes, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), tripRoutes);
app.use('/api/payroll', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), payrollRoutes);
app.use('/api/depot', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, depotRoutes);
app.use('/api/garage', authMiddleware, attachDomainContext, enforceReadOnlyAuditor, garageRoutes);
app.use('/api/garage', authMiddleware, attachDomainContext, enforceReadOnlyAuditor, sharedWorkbenchRoutes);
app.use('/api/garage', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, legacyGarageRoutes);
app.use('/api/control', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), preArrivalRoutes);
app.use('/api/control', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), fleetControlRoutes);
app.use('/api/control', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), controlFinanceRoutes);
app.use('/api/control', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true, resolvePeriodMonth: resolvePettyCashVoucherPeriod }), inventoryFinanceRoutes);
app.use('/api/boss-controls', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, bossAdvisorLifespanRoutes);
app.use('/api/ap-audit', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true, resolvePeriodMonth: resolvePettyCashVoucherPeriod }), apPettyCashAuditRoutes);
app.use('/api/audit-socials', authenticateSocialRoutes, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, socialsAuditRoutes);

// New Ecosystem Routes
app.use('/api/boss-executive', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, bossExecutiveRoutes);
app.use('/api/portal', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, middlemanAndClientRoutes);
app.use(
    '/api/operations',
    authMiddleware,
    attachDomainContext,
    enforceGarageIsolatedLogin,
    enforceReadOnlyAuditor,
    blockLockedPeriodMutations({
        allowAdminOverride: true,
        resolvePeriodMonth: async (req) => {
            const pathname = (req.originalUrl || '').split('?')[0];
            const match = pathname.match(/\/api\/operations\/ap\/fuel-lpos\/(\d+)\/reconcile$/);
            if (!match) return null;

            const result = await pool.query(
                `SELECT TO_CHAR(created_at, 'YYYY-MM') AS period_month
                 FROM fuel_lpos
                 WHERE id = $1 AND tenant_id = $2`,
                [match[1], resolveTenant(req)]
            );
            return result.rows[0]?.period_month || null;
        }
    }),
    apFuelVoucherRoutes
);
app.use(
    '/api/fuel-statements',
    authMiddleware,
    attachDomainContext,
    enforceGarageIsolatedLogin,
    enforceReadOnlyAuditor,
    blockLockedPeriodMutations({
        allowAdminOverride: true,
        resolvePeriodMonth: resolveFuelStatementPeriodMonth
    }),
    fuelStatementRoutes
);
app.use(
    '/api/ai-reconcile',
    authMiddleware,
    attachDomainContext,
    enforceGarageIsolatedLogin,
    enforceReadOnlyAuditor,
    blockLockedPeriodMutations({ allowAdminOverride: true }),
    aiReconciliationRoutes
);
app.use('/api/workspace', authenticateWorkspaceRoutes, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), hrPayrollHandoverRoutes);
app.use('/api/finance', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), arAndAuditorRoutes);
app.use('/api/accounting', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, blockLockedPeriodMutations({ allowAdminOverride: true }), payrollExcelAndQuickBooksRoutes);
app.use('/api/close', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, periodCloseRoutes);
app.use('/api/admin/access', authMiddleware, attachDomainContext, enforceGarageIsolatedLogin, enforceReadOnlyAuditor, customRoleAdminRoutes);

app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.message === 'Only .xlsx spreadsheet files are allowed.') {
        return res.status(400).json({ error: error.message });
    }
    if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Document must be 10 MB or smaller.' });
        return res.status(400).json({ error: 'Invalid document upload.' });
    }
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON request.' });
    console.error('Unhandled request error:', error);
    return res.status(500).json({ error: 'Internal server error.' });
});

app.use((_req, res) => {
    res.status(404).json({ error: 'Route not found.' });
});

const PORT = Number(process.env.PORT || 5000);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('PORT must be a valid TCP port.');
const server = app.listen(PORT, () => {
    console.log(`🚀 Difan Logistics backend running on port ${PORT}`);
});

let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; stopping HTTP server.`);
    const timeout = setTimeout(() => {
        console.error('Graceful shutdown timed out; closing active HTTP connections.');
        server.closeAllConnections();
    }, 10000);
    timeout.unref();
    server.close(async (error) => {
        clearTimeout(timeout);
        if (error) {
            console.error('HTTP server shutdown failed:', error);
            process.exitCode = 1;
        }
        try {
            await pool.end();
        } catch (poolError) {
            console.error('Database pool shutdown failed:', poolError);
            process.exitCode = 1;
        }
    });
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));