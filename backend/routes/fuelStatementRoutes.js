const express = require('express');
const multer = require('multer');
const pool = require('../config/db');
const {
    exportFuelStatementsToExcelBuffer,
    parseFuelStatementExcelBuffer,
    exportReconciledFuelStatementsToExcelBuffer,
    parseReconciledFuelStatementExcelBuffer,
    aiReconcileFuelStatements
} = require('../utils/fuelStatementWorkbook');

const router = express.Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const isXlsx =
            file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
            /\.xlsx$/i.test(file.originalname || '');
        if (!isXlsx) {
            return cb(new Error('Only .xlsx spreadsheet files are allowed.'));
        }
        return cb(null, true);
    }
});

function requireRoles(...allowedRoles) {
    const allowed = new Set(allowedRoles.map((r) => String(r).toLowerCase()));
    return (req, res, next) => {
        const roles = Array.isArray(req.userRoles)
            ? req.userRoles
            : [req.user?.role].filter(Boolean);
        const hasAccess = roles.some((r) => allowed.has(String(r).toLowerCase()));
        if (!hasAccess) {
            return res.status(403).json({ error: 'Forbidden: insufficient role privileges.' });
        }
        return next();
    };
}

function resolveTenantId(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

router.get(
    '/export',
    requireRoles('Admin', 'Boss', 'Accounts_Payable', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenantId(req);
            const { period_month } = req.query;
            const params = [tenantId];
            let sql = `
                SELECT id, statement_ref, fuel_date, truck_plate, driver_name, lpo_number,
                       distance_km, lpo_liters, actual_liters_taken, lpo_total_cost_kes,
                       invoice_amount_kes, benchmark_rate_l_per_km
                FROM fuel_statements
                WHERE tenant_id = $1
            `;
            if (period_month) {
                params.push(`${String(period_month).trim()}-%`);
                sql += ` AND fuel_date LIKE $2`;
            }
            sql += ` ORDER BY fuel_date ASC, id ASC`;

            const { rows } = await pool.query(sql, params);
            const buffer = await exportFuelStatementsToExcelBuffer(rows);

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename="fuel-statements.xlsx"');
            res.setHeader('Cache-Control', 'private, no-store');
            return res.status(200).send(Buffer.from(buffer));
        } catch (err) {
            console.error('Export fuel statements error:', err);
            return res.status(500).json({ error: 'Failed to export fuel statements.' });
        }
    }
);

router.get(
    '/reconciled/export',
    requireRoles('Admin', 'Boss', 'Accounts_Payable', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenantId(req);
            const { period_month } = req.query;
            const params = [tenantId];
            let sql = `
                SELECT id, statement_ref, fuel_date, truck_plate, driver_name, lpo_number,
                       distance_km, lpo_liters, actual_liters_taken, lpo_total_cost_kes,
                       invoice_amount_kes, benchmark_rate_l_per_km, expected_liters,
                       variance_liters, variance_percent, discrepancy_flagged,
                       discrepancy_notes, reconciliation_status
                FROM fuel_statements
                WHERE tenant_id = $1
            `;
            if (period_month) {
                params.push(`${String(period_month).trim()}-%`);
                sql += ` AND fuel_date LIKE $2`;
            }
            sql += ` ORDER BY fuel_date ASC, id ASC`;

            const { rows } = await pool.query(sql, params);
            const buffer = await exportReconciledFuelStatementsToExcelBuffer(rows);

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename="reconciled-fuel-statements.xlsx"');
            res.setHeader('Cache-Control', 'private, no-store');
            return res.status(200).send(Buffer.from(buffer));
        } catch (err) {
            console.error('Export reconciled fuel statements error:', err);
            return res.status(500).json({ error: 'Failed to export reconciled fuel statements.' });
        }
    }
);

router.post(
    '/import',
    requireRoles('Admin', 'Accounts_Payable', 'FleetManager'),
    upload.single('workbook'),
    async (req, res) => {
        if (!req.file?.buffer) {
            return res.status(400).json({ error: 'Uploaded .xlsx file ("workbook") is required.' });
        }

        const { rows, errors } = await parseFuelStatementExcelBuffer(req.file.buffer);
        if (errors.length > 0) {
            return res.status(400).json({ error: 'Invalid fuel statement workbook.', errors });
        }

        const tenantId = resolveTenantId(req);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const item of rows) {
                await client.query(
                    `
                    INSERT INTO fuel_statements (
                        tenant_id, statement_ref, fuel_date, truck_plate, driver_name,
                        lpo_number, distance_km, lpo_liters, actual_liters_taken,
                        lpo_total_cost_kes, invoice_amount_kes, benchmark_rate_l_per_km,
                        expected_liters, variance_liters, variance_percent,
                        discrepancy_flagged, discrepancy_notes, reconciliation_status,
                        created_by
                    )
                    VALUES (
                        $1, $2, $3, $4, $5,
                        $6, $7, $8, $9,
                        $10, $11, $12,
                        $13, $14, $15,
                        $16, $17, $18,
                        $19
                    )
                    `,
                    [
                        tenantId,
                        item.statement_ref || null,
                        item.fuel_date || null,
                        item.truck_plate,
                        item.driver_name || null,
                        item.lpo_number || null,
                        item.distance_km,
                        item.lpo_liters,
                        item.actual_liters_taken,
                        item.lpo_total_cost_kes,
                        item.invoice_amount_kes,
                        item.benchmark_rate_l_per_km,
                        item.expected_liters,
                        item.variance_liters,
                        item.variance_percent,
                        item.discrepancy_flagged,
                        item.discrepancy_notes,
                        item.discrepancy_flagged ? 'FlaggedForReview' : 'PendingReview',
                        req.user?.id || null
                    ]
                );
            }
            await client.query('COMMIT');
            return res.status(201).json({ count: rows.length, rows });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Import fuel statements error:', err);
            return res.status(500).json({ error: 'Failed to import fuel statements.' });
        } finally {
            client.release();
        }
    }
);

router.post(
    '/reconciled/import',
    requireRoles('Admin', 'Accounts_Payable', 'FleetManager'),
    upload.single('workbook'),
    async (req, res) => {
        if (!req.file?.buffer) {
            return res.status(400).json({ error: 'Uploaded .xlsx file ("workbook") is required.' });
        }

        const { rows, errors } = await parseReconciledFuelStatementExcelBuffer(req.file.buffer);
        if (errors.length > 0) {
            return res.status(400).json({ error: 'Invalid reconciled fuel statement workbook.', errors });
        }

        const tenantId = resolveTenantId(req);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const item of rows) {
                await client.query(
                    `
                    INSERT INTO fuel_statements (
                        tenant_id, statement_ref, fuel_date, truck_plate, driver_name,
                        lpo_number, distance_km, lpo_liters, actual_liters_taken,
                        lpo_total_cost_kes, invoice_amount_kes, benchmark_rate_l_per_km,
                        expected_liters, variance_liters, variance_percent,
                        discrepancy_flagged, discrepancy_notes, reconciliation_status,
                        created_by
                    )
                    VALUES (
                        $1, $2, $3, $4, $5,
                        $6, $7, $8, $9,
                        $10, $11, $12,
                        $13, $14, $15,
                        $16, $17, $18,
                        $19
                    )
                    `,
                    [
                        tenantId,
                        item.statement_ref || null,
                        item.fuel_date || null,
                        item.truck_plate,
                        item.driver_name || null,
                        item.lpo_number || null,
                        item.distance_km,
                        item.lpo_liters,
                        item.actual_liters_taken,
                        item.lpo_total_cost_kes,
                        item.invoice_amount_kes,
                        item.benchmark_rate_l_per_km,
                        item.expected_liters,
                        item.variance_liters,
                        item.variance_percent,
                        item.discrepancy_flagged,
                        item.discrepancy_notes,
                        item.reconciliation_status,
                        req.user?.id || null
                    ]
                );
            }
            await client.query('COMMIT');
            return res.status(201).json({ count: rows.length, rows });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Import reconciled fuel statements error:', err);
            return res.status(500).json({ error: 'Failed to import reconciled fuel statements.' });
        } finally {
            client.release();
        }
    }
);

router.post(
    '/ai-reconcile',
    requireRoles('Admin', 'Accounts_Payable', 'FleetManager'),
    async (req, res) => {
        try {
            const tenantId = resolveTenantId(req);
            let records = Array.isArray(req.body?.rows) ? req.body.rows : null;

            if (!records) {
                const { rows } = await pool.query(
                    `
                    SELECT id, statement_ref, fuel_date, truck_plate, driver_name, lpo_number,
                           distance_km, lpo_liters, actual_liters_taken, lpo_total_cost_kes,
                           invoice_amount_kes, benchmark_rate_l_per_km, discrepancy_flagged,
                           discrepancy_notes, reconciliation_status
                    FROM fuel_statements
                    WHERE tenant_id = $1
                    ORDER BY fuel_date ASC, id ASC
                    `,
                    [tenantId]
                );
                records = rows;
            }

            const aiAssistFn = typeof req.app?.locals?.fuelAiAssistFn === 'function'
                ? req.app.locals.fuelAiAssistFn
                : null;

            const result = await aiReconcileFuelStatements(records, { aiAssistFn });
            return res.status(200).json(result);
        } catch (err) {
            console.error('AI reconcile fuel statements error:', err);
            return res.status(500).json({ error: 'Failed to run AI fuel statement reconciliation.' });
        }
    }
);

module.exports = router;