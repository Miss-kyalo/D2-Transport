const express = require('express');
const crypto = require('crypto');
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');
const {
    computeFixedMonthlyPayroll,
    validateAdvanceRequest,
    validateSalaryDispute,
    verifyStatutoryReceipt
} = require('../utils/payrollAndCutoffRules');

const router = express.Router();

router.post('/payroll/mass-generate', requireAnyDomainRole('HR', 'PayrollOfficer', 'Admin'), async (req, res, next) => {
    try {
        const { period_month, rows = [] } = req.body;
        if (!period_month || !Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ error: 'period_month and non-empty rows array are required.' });
        }

        const generated = [];
        for (const r of rows) {
            const calc = computeFixedMonthlyPayroll({
                basicPay: r.basic_pay,
                housingAllowance: r.housing_allowance,
                paidOffDaysAmount: r.paid_off_days_amount,
                statutoryDeductions: r.statutory_deductions,
                salaryAdvanceDeduction: r.salary_advance_deduction
            });

            const upserted = await pool.query(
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
                    req.tenantId,
                    r.user_id,
                    period_month,
                    calc.basic_pay,
                    calc.housing_allowance,
                    calc.paid_off_days_amount,
                    calc.gross_pay,
                    calc.statutory_deductions,
                    calc.salary_advance_deduction,
                    calc.net_pay
                ]
            );
            generated.push({ ...upserted.rows[0], consent_statement: calc.consent_statement });
        }

        await writeAuditLog(pool, {
            tenantId: req.tenantId,
            actorId: req.user.id,
            actorRoles: req.userRoles,
            action: 'PAYSLIPS_MASS_GENERATED',
            entityType: 'employee_payroll_cycles',
            entityId: period_month,
            reason: `Generated ${generated.length} payslips for ${period_month}`
        });

        res.status(201).json({ period_month, generated_count: generated.length, payslips: generated });
    } catch (err) {
        next(err);
    }
});

router.post('/payroll/sign-payslip-and-consent', requireAnyDomainRole('HR', 'PayrollOfficer', 'Driver', 'Mechanic', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Admin'), async (req, res, next) => {
    try {
        const { user_id, period_month, sign_payslip, sign_consent } = req.body;
        if (user_id && String(user_id) !== String(req.user.id)) {
            return res.status(404).json({ error: 'Payroll cycle record not found.' });
        }
        const now = new Date();

        const updated = await pool.query(
            `UPDATE employee_payroll_cycles
             SET payslip_signed_at = CASE WHEN $1::boolean THEN COALESCE(payslip_signed_at, $2) ELSE payslip_signed_at END,
                 consent_signed_at = CASE WHEN $3::boolean THEN COALESCE(consent_signed_at, $2) ELSE consent_signed_at END
             WHERE tenant_id = $4 AND user_id = $5 AND period_month = $6
             RETURNING id, user_id, period_month, payslip_signed_at, consent_signed_at`,
            [Boolean(sign_payslip), now, Boolean(sign_consent), req.tenantId, req.user.id, period_month]
        );

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Payroll cycle record not found.' });
        }

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.post('/payroll/advance-request', requireAnyDomainRole('HR', 'PayrollOfficer', 'Driver', 'Mechanic', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Admin'), async (req, res, next) => {
    try {
        const { user_id, period_month, amount_kes, request_date } = req.body;
        const canManagePayroll = req.userRoles?.some((role) => ['HR', 'PayrollOfficer', 'Admin'].includes(role));
        if (user_id && String(user_id) !== String(req.user.id) && !canManagePayroll) {
            return res.status(404).json({ error: 'Payroll cycle record not found for employee and period.' });
        }
        const targetUserId = canManagePayroll && user_id ? user_id : req.user.id;
        const effectiveDate = request_date ? new Date(request_date) : new Date();

        const cycleRes = await pool.query(
            `SELECT * FROM employee_payroll_cycles
             WHERE tenant_id = $1 AND user_id = $2 AND period_month = $3`,
            [req.tenantId, targetUserId, period_month]
        );

        if (cycleRes.rows.length === 0) {
            return res.status(404).json({ error: 'Payroll cycle record not found for employee and period.' });
        }

        const cycle = cycleRes.rows[0];
        const check = validateAdvanceRequest({
            requestDate: effectiveDate,
            payslipSignedAt: cycle.payslip_signed_at,
            consentSignedAt: cycle.consent_signed_at
        });

        if (!check.allowed) {
            return res.status(403).json({ error: check.reason });
        }

        const amt = Number(amount_kes || 0);
        if (amt <= 0) {
            return res.status(400).json({ error: 'amount_kes must be greater than 0.' });
        }

        const updated = await pool.query(
            `UPDATE employee_payroll_cycles
             SET advance_requested_kes = $1,
                 advance_requested_at = $2,
                 salary_advance_deduction = COALESCE(salary_advance_deduction, 0) + $1
             WHERE id = $3
             RETURNING *`,
            [amt, effectiveDate, cycle.id]
        );

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

router.post('/payroll/dispute', requireAnyDomainRole('HR', 'PayrollOfficer', 'Driver', 'Mechanic', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Admin'), async (req, res, next) => {
    try {
        const { user_id, period_month, dispute_type, notes, dispute_date } = req.body;
        const canManagePayroll = req.userRoles?.some((role) => ['HR', 'PayrollOfficer', 'Admin'].includes(role));
        if (user_id && String(user_id) !== String(req.user.id) && !canManagePayroll) {
            return res.status(404).json({ error: 'Payroll cycle record not found.' });
        }
        const targetUserId = canManagePayroll && user_id ? user_id : req.user.id;
        const effectiveDate = dispute_date ? new Date(dispute_date) : new Date();

        const salaryCheck = validateSalaryDispute({ disputeDate: effectiveDate });
        if (dispute_type === 'salary' && !salaryCheck.within_salary_dispute_window) {
            return res.status(403).json({
                error: 'Salary disputes close 2 days before month-end.',
                policy_note: salaryCheck.dispute_policy_note
            });
        }

        await pool.query(
            `UPDATE employee_payroll_cycles
             SET salary_dispute_filed_at = CASE WHEN $1 = 'salary' THEN $2 ELSE salary_dispute_filed_at END,
                 other_dispute_notes = CASE WHEN $1 != 'salary' THEN $3 ELSE other_dispute_notes END
             WHERE tenant_id = $4 AND user_id = $5 AND period_month = $6`,
            [dispute_type || 'other', effectiveDate, notes || null, req.tenantId, targetUserId, period_month]
        );

        res.status(201).json({
            status: 'Logged',
            policy_note: 'Any other dispute is resolved with the advance—no payments in between.'
        });
    } catch (err) {
        next(err);
    }
});

router.post('/statutory/remittances', requireAnyDomainRole('PayrollOfficer', 'HR', 'Admin'), async (req, res, next) => {
    try {
        const { period_month, statutory_type, amount_kes, payment_date, payment_narrative, receipt_file_url } = req.body;
        const check = verifyStatutoryReceipt({
            statutoryType: statutory_type,
            paymentDate: payment_date,
            periodMonth: period_month,
            paymentNarrative: payment_narrative,
            receiptFileUrl: receipt_file_url
        });

        const inserted = await pool.query(
            `INSERT INTO statutory_remittances
             (tenant_id, period_month, statutory_type, amount_kes, payment_date,
              payment_narrative, receipt_file_url, period_date_matches, narrative_matches,
              verified_by, verified_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING *`,
            [
                req.tenantId,
                period_month,
                statutory_type,
                Number(amount_kes || 0),
                payment_date,
                payment_narrative,
                receipt_file_url,
                check.period_date_matches,
                check.narrative_matches,
                req.user.id,
                new Date()
            ]
        );

        res.status(201).json({ verification: check, record: inserted.rows[0] });
    } catch (err) {
        next(err);
    }
});

router.post('/garage/handover/mechanic-request', requireAnyDomainRole('Mechanic', 'GarageLead', 'Admin'), async (req, res, next) => {
    try {
        const {
            work_order_id,
            supervisor_id,
            disbursed_serial_no,
            replacement_serial_no,
            is_new_client,
            new_client_username,
            new_client_phone
        } = req.body;

        let createdClientId = null;
        if (is_new_client && new_client_username) {
            const existingClient = await pool.query(
                `SELECT id FROM users
                 WHERE username = $1 AND tenant_id = $2 AND role = 'Client'
                 LIMIT 1`,
                [new_client_username, req.tenantId]
            );
            if (existingClient.rows[0]) {
                createdClientId = existingClient.rows[0].id;
            } else {
                const clientInsert = await pool.query(
                `INSERT INTO users (tenant_id, username, password_hash, role, phone_number, onboarding_status)
                 VALUES ($1, $2, $3, 'Client', $4, 'Active')
                 ON CONFLICT (username) DO NOTHING
                 RETURNING id`,
                    [req.tenantId, new_client_username, 'managed_via_handover', new_client_phone || null]
                );
                if (!clientInsert.rows[0]) {
                    return res.status(409).json({ error: 'Client username is unavailable.' });
                }
                createdClientId = clientInsert.rows[0].id;
            }
        }

        const serialMatched = Boolean(
            disbursed_serial_no &&
            replacement_serial_no &&
            String(disbursed_serial_no).trim() === String(replacement_serial_no).trim()
        );

        const inserted = await pool.query(
            `INSERT INTO garage_handover_records
             (tenant_id, work_order_id, mechanic_id, supervisor_id, disbursed_serial_no,
              replacement_serial_no, serial_matched, is_new_client, client_user_id, quote_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'DraftByMechanic')
             RETURNING *`,
            [
                req.tenantId,
                work_order_id,
                req.user.id,
                supervisor_id || null,
                disbursed_serial_no || null,
                replacement_serial_no || null,
                serialMatched,
                Boolean(is_new_client),
                createdClientId
            ]
        );

        res.status(201).json({
            note: 'Mechanic logged part request/serial check. Quote generation and client QR sending require Supervisor or Fleet Manager.',
            handover: inserted.rows[0]
        });
    } catch (err) {
        next(err);
    }
});

router.post('/garage/handover/:id/supervisor-send-qr', requireAnyDomainRole('FleetManager', 'GarageLead', 'Admin'), async (req, res, next) => {
    try {
        const { id } = req.params;
        const qrToken = crypto.randomBytes(10).toString('hex');

        const updated = await pool.query(
            `UPDATE garage_handover_records
             SET supervisor_id = $1,
                 quote_status = 'SentBySupervisor',
                 qr_token = COALESCE(qr_token, $2)
             WHERE id = $3 AND tenant_id = $4
             RETURNING *`,
            [req.user.id, qrToken, id, req.tenantId]
        );

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Handover record not found.' });
        }

        res.json({
            handover: updated.rows[0],
            client_options: ['shop', 'garage_bill']
        });
    } catch (err) {
        next(err);
    }
});

router.post('/garage/handover/qr/:qrToken/client-choice', async (req, res, next) => {
    try {
        const { qrToken } = req.params;
        const { choice } = req.body;
        if (!/^[a-f0-9]{20}$/.test(qrToken) || !['shop', 'garage_bill'].includes(choice)) {
            return res.status(400).json({ error: "choice must be 'shop' or 'garage_bill'." });
        }

        const updated = await pool.query(
            `UPDATE garage_handover_records
             SET client_choice = $1,
                 quote_status = $2
             WHERE qr_token = $3
               AND quote_status = 'SentBySupervisor'
               AND client_choice IS NULL
             RETURNING id, client_choice, quote_status`,
            [choice, choice === 'shop' ? 'ClientShopSelected' : 'GarageBilledSelected', qrToken]
        );

        if (updated.rows.length === 0) {
            return res.status(404).json({ error: 'Invalid or expired QR token.' });
        }

        res.json(updated.rows[0]);
    } catch (err) {
        next(err);
    }
});

module.exports = router;