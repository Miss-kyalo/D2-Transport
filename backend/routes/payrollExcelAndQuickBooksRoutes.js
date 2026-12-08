const express = require('express');
const multer = require('multer');
const pool = require('../config/db');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');
const {
    exportPayrollCyclesToExcelBuffer,
    parsePayrollExcelBuffer,
    buildQuickBooksSyncBatch
} = require('../utils/excelPayrollAndQuickBooks');

const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
});

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.get(
    '/payroll/export-excel',
    requireAnyDomainRole('HR', 'PayrollOfficer', 'PayrollAccountant', 'Admin', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const periodMonth = req.query.period_month || new Date().toISOString().slice(0, 7);

            if (typeof periodMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
                return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
            }

            const result = await pool.query(
                `SELECT *
                 FROM employee_payroll_cycles
                 WHERE tenant_id = $1 AND period_month = $2
                 ORDER BY user_id ASC`,
                [tenantId, periodMonth]
            );

            const buffer = await exportPayrollCyclesToExcelBuffer(result.rows);

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PAYROLL_EXPORTED_TO_EXCEL',
                entityType: 'employee_payroll_cycles',
                entityId: periodMonth,
                reason: `Exported ${result.rows.length} payroll cycles to Excel`,
                payload: { period_month: periodMonth, row_count: result.rows.length }
            });

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename="payroll-${periodMonth}.xlsx"`);
            res.send(buffer);
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/payroll/import-excel',
    requireAnyDomainRole('HR', 'PayrollOfficer', 'PayrollAccountant', 'Admin'),
    upload.single('file'),
    async (req, res, next) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ error: 'Excel file upload under field name "file" is required.' });
            }

            const periodMonth = req.body?.period_month || new Date().toISOString().slice(0, 7);
            if (typeof periodMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
                return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
            }

            const parsedRows = await parsePayrollExcelBuffer(req.file.buffer, periodMonth);
            if (parsedRows.length === 0) {
                return res.status(400).json({ error: 'No valid payroll rows found in spreadsheet.' });
            }

            const userIds = [...new Set(parsedRows.map((r) => Number(r.user_id)).filter(Number.isSafeInteger))];
            const usersRes = await client.query(
                `SELECT id FROM users WHERE tenant_id = $1 AND id = ANY($2::int[])`,
                [tenantId, userIds]
            );
            const validUserIds = new Set(usersRes.rows.map((u) => Number(u.id)));
            const invalidRow = parsedRows.find((r) => !validUserIds.has(Number(r.user_id)));
            if (invalidRow) {
                return res.status(400).json({
                    error: `Employee user_id ${invalidRow.user_id} was not found in this tenant.`
                });
            }

            await client.query('BEGIN');
            const imported = [];
            for (const row of parsedRows) {
                const upserted = await client.query(
                    `INSERT INTO employee_payroll_cycles
                     (tenant_id, user_id, period_month, basic_pay, housing_allowance,
                      paid_off_days_amount, gross_pay, statutory_deductions,
                      salary_advance_deduction, net_pay, payslip_generated)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)
                     ON CONFLICT (tenant_id, user_id, period_month)
                     DO UPDATE SET
                        basic_pay = EXCLUDED.basic_pay,
                        housing_allowance = EXCLUDED.housing_allowance,
                        paid_off_days_amount = EXCLUDED.paid_off_days_amount,
                        gross_pay = EXCLUDED.gross_pay,
                        statutory_deductions = EXCLUDED.statutory_deductions,
                        salary_advance_deduction = EXCLUDED.salary_advance_deduction,
                        net_pay = EXCLUDED.net_pay,
                        payslip_generated = TRUE
                     RETURNING *`,
                    [
                        tenantId,
                        row.user_id,
                        row.period_month,
                        row.basic_pay,
                        row.housing_allowance,
                        row.paid_off_days_amount,
                        row.gross_pay,
                        row.statutory_deductions,
                        row.salary_advance_deduction,
                        row.net_pay
                    ]
                );
                imported.push(upserted.rows[0]);
            }

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PAYROLL_IMPORTED_FROM_EXCEL',
                entityType: 'employee_payroll_cycles',
                entityId: periodMonth,
                reason: `Imported ${imported.length} payroll rows from Excel`,
                payload: { period_month: periodMonth, imported_count: imported.length }
            });

            await client.query('COMMIT');

            res.status(201).json({
                period_month: periodMonth,
                imported_count: imported.length,
                records: imported
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            next(err);
        } finally {
            client.release();
        }
    }
);

router.post(
    '/quickbooks/preview-sync',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Admin', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const periodMonth = req.body?.period_month || new Date().toISOString().slice(0, 7);

            if (typeof periodMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
                return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
            }

            const isApOnly = actorRoles.includes('Accounts_Payable') &&
                !actorRoles.includes('Accounts_Receivable') &&
                !actorRoles.includes('Admin') &&
                !actorRoles.includes('Auditor');

            const [invoicesRes, billsRes, vouchersRes] = await Promise.all([
                isApOnly
                    ? Promise.resolve({ rows: [] })
                    : pool.query(
                        `SELECT id, amount_kes, status FROM invoices WHERE tenant_id = $1`,
                        [tenantId]
                    ),
                pool.query(
                    `SELECT id, lpo_number, total_lpo_cost, invoice_amount_kes, discrepancy_flagged
                     FROM fuel_lpos WHERE tenant_id = $1`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT id, voucher_number, total_amount_kes, release_status
                     FROM mileage_petty_cash_vouchers WHERE tenant_id = $1`,
                    [tenantId]
                )
            ]);

            const batch = buildQuickBooksSyncBatch({
                tenantId,
                periodMonth,
                invoices: invoicesRes.rows,
                bills: billsRes.rows,
                vouchers: vouchersRes.rows
            });

            res.json(stripRestrictedFinanceFields(batch, actorRoles));
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/quickbooks/confirm-sync',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Admin'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { period_month, confirmed_refs = [] } = req.body || {};

            if (!Array.isArray(confirmed_refs) || confirmed_refs.length === 0) {
                return res.status(400).json({ error: 'confirmed_refs array is required for human-confirmed sync.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'QUICKBOOKS_SYNC_CONFIRMED',
                entityType: 'quickbooks_sync',
                entityId: period_month || 'current',
                reason: 'Human-confirmed accounting ledger batch',
                payload: { period_month: period_month || null, confirmed_refs }
            });

            res.json({
                status: 'ConfirmedAndQueued',
                period_month: period_month || null,
                confirmed_count: confirmed_refs.length
            });
        } catch (err) {
            next(err);
        }
    }
);

module.exports = router;