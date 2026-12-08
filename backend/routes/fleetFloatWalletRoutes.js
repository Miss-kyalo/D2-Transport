const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.use(verifyToken);

// Live Fleet Manager Wallet Balance & Today's Vouchers
router.get(
    '/wallet',
    requireAnyDomainRole('Admin', 'Boss', 'FleetManager', 'Accounts_Payable', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const targetDate = req.query.date || new Date().toISOString().slice(0, 10);

            if (typeof targetDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
                return res.status(400).json({ error: 'date must be in YYYY-MM-DD format.' });
            }

            const [balRes, txnsRes, vouchersRes, closeoutsRes] = await Promise.all([
                pool.query(
                    `SELECT
                        COALESCE(SUM(CASE WHEN txn_type IN ('TOP_UP', 'CHANGE_RETURN') THEN amount ELSE -amount END), 0)::numeric(12,2) AS wallet_balance
                     FROM fleet_float_wallet_txns
                     WHERE tenant_id = $1`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT * FROM fleet_float_wallet_txns
                     WHERE tenant_id = $1 AND txn_date = $2::date
                     ORDER BY id DESC`,
                    [tenantId, targetDate]
                ),
                pool.query(
                    `SELECT v.*, u.name AS requester_name
                     FROM petty_cash_vouchers v
                     JOIN users u ON v.requested_by = u.id AND u.tenant_id = v.tenant_id
                     WHERE v.tenant_id = $1 AND (v.created_at::date = $2::date OR v.status != 'Reconciled')
                     ORDER BY v.created_at DESC`,
                    [tenantId, targetDate]
                ),
                pool.query(
                    `SELECT * FROM daily_petty_cash_closeouts
                     WHERE tenant_id = $1
                     ORDER BY closeout_date DESC
                     LIMIT 14`,
                    [tenantId]
                )
            ]);

            const unverifiedOut = vouchersRes.rows
                .filter((v) => v.status === 'Disbursed')
                .reduce((sum, v) => sum + Number(v.amount_disbursed || 0), 0);

            res.json(stripRestrictedFinanceFields({
                date: targetDate,
                wallet_balance: Number(balRes.rows[0]?.wallet_balance || 0),
                unaccounted_in_field: Number(unverifiedOut.toFixed(2)),
                transactions: txnsRes.rows,
                vouchers: vouchersRes.rows,
                closeouts: closeoutsRes.rows
            }, actorRoles));
        } catch (err) {
            res.status(500).json({ error: 'Failed to load Fleet Manager petty cash wallet.' });
        }
    }
);

// Boss Top-Up into Fleet Manager In-App Float
router.post('/wallet/top-up', requireAnyDomainRole('Admin', 'Boss'), async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { fleet_manager_id, amount, reference_no, description = 'Boss Float Top-Up' } = req.body || {};
        const amt = Number(amount);

        if (!Number.isFinite(amt) || amt <= 0 || !reference_no || !String(reference_no).trim()) {
            return res.status(400).json({ error: 'Positive amount and Bank/M-Pesa reference are required.' });
        }

        const targetManagerId = fleet_manager_id || req.user.id;
        const managerRes = await pool.query(
            `SELECT id FROM users WHERE id = $1 AND tenant_id = $2`,
            [targetManagerId, tenantId]
        );
        if (!managerRes.rows.length) {
            return res.status(404).json({ error: 'Fleet manager not found in this tenant.' });
        }

        const normalizedRef = String(reference_no).trim().toUpperCase();
        const created = await pool.query(
            `INSERT INTO fleet_float_wallet_txns
             (tenant_id, fleet_manager_id, txn_type, reference_no, description, amount, created_by)
             VALUES ($1, $2, 'TOP_UP', $3, $4, $5, $6)
             RETURNING *`,
            [tenantId, targetManagerId, normalizedRef, description, amt, req.user.id]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'FLEET_FLOAT_TOP_UP',
            entityType: 'fleet_float_wallet_txns',
            entityId: created.rows[0].id,
            reason: description,
            payload: { fleet_manager_id: targetManagerId, reference_no: normalizedRef, amount: amt }
        });

        res.status(201).json({
            message: `Loaded KES ${amt.toLocaleString()} into Fleet Manager Float Wallet.`,
            txn: created.rows[0]
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to top up Fleet Manager float.' });
    }
});

// Fleet Manager Disburses Petty Cash from In-App Float
router.post(
    '/wallet/disburse/:voucherId',
    requireAnyDomainRole('FleetManager', 'Admin', 'Boss'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { voucherId } = req.params;
            const { amount_disbursed, payout_ref } = req.body || {};
            const amt = Number(amount_disbursed);

            if (!Number.isFinite(amt) || amt <= 0) {
                return res.status(400).json({ error: 'A positive disbursement amount is required.' });
            }

            await client.query('BEGIN');
            const balRes = await client.query(
                `SELECT COALESCE(SUM(CASE WHEN txn_type IN ('TOP_UP', 'CHANGE_RETURN') THEN amount ELSE -amount END), 0)::numeric(12,2) AS bal
                 FROM fleet_float_wallet_txns
                 WHERE tenant_id = $1`,
                [tenantId]
            );
            const currentBal = Number(balRes.rows[0]?.bal || 0);
            if (amt > currentBal) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: `Insufficient Fleet Float balance (KES ${currentBal.toLocaleString()} available). Request Boss Top-Up.`
                });
            }

            const vRes = await client.query(
                `UPDATE petty_cash_vouchers
                 SET amount_disbursed = $1,
                     bank_or_float_ref = COALESCE($2, voucher_no),
                     status = 'Disbursed',
                     approved_by = $3
                 WHERE id = $4 AND tenant_id = $5
                 RETURNING *`,
                [amt, payout_ref || null, req.user.id, voucherId, tenantId]
            );
            if (!vRes.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Voucher not found.' });
            }
            const v = vRes.rows[0];
            const finalRef = payout_ref || v.voucher_no;

            await client.query(
                `INSERT INTO fleet_float_wallet_txns
                 (tenant_id, fleet_manager_id, txn_type, voucher_id, reference_no, description, amount, created_by)
                 VALUES ($1, $2, 'DISBURSE', $3, $4, $5, $6, $7)`,
                [tenantId, req.user.id, v.id, finalRef, `Disbursed ${v.voucher_no}: ${v.purpose}`, amt, req.user.id]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'FLEET_FLOAT_DISBURSED',
                entityType: 'petty_cash_vouchers',
                entityId: v.id,
                reason: `Disbursed ${v.voucher_no} (${finalRef})`,
                payload: { voucher_no: v.voucher_no, amount_disbursed: amt, payout_ref: finalRef }
            });

            await client.query('COMMIT');
            res.json({ message: `Disbursed KES ${amt.toLocaleString()} from Fleet Float Wallet.`, voucher: v });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Failed to disburse from Fleet Float.' });
        } finally {
            client.release();
        }
    }
);

// End-of-Day Reconciled Petty Cash Closeout -> Feeds Boss Terminal & Accounting Ledger
router.post(
    '/wallet/daily-closeout',
    requireAnyDomainRole('FleetManager', 'Admin', 'Boss'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const closeDate = req.body?.closeout_date || new Date().toISOString().slice(0, 10);

            if (typeof closeDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(closeDate)) {
                return res.status(400).json({ error: 'closeout_date must be in YYYY-MM-DD format.' });
            }

            await client.query('BEGIN');

            const [txnsRes, vRes, balRes] = await Promise.all([
                client.query(
                    `SELECT * FROM fleet_float_wallet_txns WHERE tenant_id = $1 AND txn_date = $2::date`,
                    [tenantId, closeDate]
                ),
                client.query(
                    `SELECT * FROM petty_cash_vouchers WHERE tenant_id = $1 AND created_at::date = $2::date`,
                    [tenantId, closeDate]
                ),
                client.query(
                    `SELECT COALESCE(SUM(CASE WHEN txn_type IN ('TOP_UP', 'CHANGE_RETURN') THEN amount ELSE -amount END), 0)::numeric(12,2) AS bal
                     FROM fleet_float_wallet_txns
                     WHERE tenant_id = $1`,
                    [tenantId]
                )
            ]);

            const topUps = txnsRes.rows.filter((t) => t.txn_type === 'TOP_UP').reduce((s, t) => s + Number(t.amount), 0);
            const disbursed = txnsRes.rows.filter((t) => t.txn_type === 'DISBURSE').reduce((s, t) => s + Number(t.amount), 0);
            const verifiedSpent = vRes.rows.filter((v) => v.receipt_verified).reduce((s, v) => s + Number(v.actual_spent || 0), 0);
            const unaccounted = vRes.rows.filter((v) => v.status === 'Disbursed').reduce((s, v) => s + Number(v.amount_disbursed || 0), 0);
            const closingBal = Number(balRes.rows[0]?.bal || 0);
            const openingBal = Number((closingBal - topUps + verifiedSpent).toFixed(2));

            const saved = await client.query(
                `INSERT INTO daily_petty_cash_closeouts
                 (tenant_id, closeout_date, fleet_manager_id, opening_balance, top_ups_total, disbursed_total, verified_etims_spent, unaccounted_pending, closing_wallet_balance, status)
                 VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, 'Submitted to Boss')
                 ON CONFLICT (tenant_id, closeout_date) DO UPDATE SET
                    fleet_manager_id = EXCLUDED.fleet_manager_id,
                    opening_balance = EXCLUDED.opening_balance,
                    top_ups_total = EXCLUDED.top_ups_total,
                    disbursed_total = EXCLUDED.disbursed_total,
                    verified_etims_spent = EXCLUDED.verified_etims_spent,
                    unaccounted_pending = EXCLUDED.unaccounted_pending,
                    closing_wallet_balance = EXCLUDED.closing_wallet_balance,
                    status = 'Submitted to Boss'
                 RETURNING *`,
                [tenantId, closeDate, req.user.id, openingBal, topUps, disbursed, verifiedSpent, unaccounted, closingBal]
            );

            // Post verified daily eTIMS petty cash spend into central Bank/Accounting Ledger
            if (verifiedSpent > 0) {
                await client.query(
                    `INSERT INTO bank_ledger_entries
                     (tenant_id, entry_date, account_name, bank_reference, entry_type, department_source, description, amount, currency, reconciled, reconciled_by, recorded_by)
                     VALUES ($1, $2::date, 'Fleet Petty Cash Float', $3, 'DEBIT', 'FLEET_TRANSPORT', $4, $5, 'KES', TRUE, $6, $6)
                     ON CONFLICT (bank_reference) DO UPDATE SET
                        tenant_id = EXCLUDED.tenant_id,
                        amount = EXCLUDED.amount,
                        description = EXCLUDED.description,
                        reconciled_by = EXCLUDED.reconciled_by`,
                    [
                        tenantId,
                        closeDate,
                        `PC-CLOSE-${tenantId}-${closeDate}`,
                        'Reconciled Daily Fleet Petty Cash (eTIMS Verified)',
                        verifiedSpent,
                        req.user.id
                    ]
                );
            }

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'FLEET_FLOAT_DAILY_CLOSEOUT',
                entityType: 'daily_petty_cash_closeouts',
                entityId: saved.rows[0].id,
                reason: `Submitted closeout for ${closeDate}`,
                payload: {
                    closeout_date: closeDate,
                    verified_etims_spent: verifiedSpent,
                    closing_wallet_balance: closingBal
                }
            });

            await client.query('COMMIT');
            res.json({
                message: `Daily petty cash closeout for ${closeDate} reconciled and sent to Boss Terminal & Accounting Ledger.`,
                closeout: saved.rows[0]
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Failed to submit daily petty cash closeout.' });
        } finally {
            client.release();
        }
    }
);

// Boss Final Sign-Off on Daily Closeout
router.patch(
    '/wallet/daily-closeout/:id/verify',
    requireAnyDomainRole('Admin', 'Boss'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const updated = await pool.query(
                `UPDATE daily_petty_cash_closeouts
                 SET status = 'Boss Verified', boss_verified_by = $1, boss_verified_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND tenant_id = $3
                 RETURNING *`,
                [req.user.id, req.params.id, tenantId]
            );
            if (!updated.rows.length) {
                return res.status(404).json({ error: 'Daily closeout not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'FLEET_FLOAT_CLOSEOUT_VERIFIED',
                entityType: 'daily_petty_cash_closeouts',
                entityId: req.params.id,
                reason: 'Boss verified daily petty cash closeout',
                payload: { closeout_date: updated.rows[0].closeout_date }
            });

            res.json({ message: 'Daily petty cash closeout verified by Boss.', closeout: updated.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Failed to verify daily closeout.' });
        }
    }
);

module.exports = router;