const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');
const { loadPurchaseLines, comparePurchaseItems } = require('../utils/pettyCashPurchaseAudit');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.use(requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Admin'));

router.get('/reconciled-petty-cash', async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const page = req.query.page === undefined ? 1 : Number(req.query.page);
        const limit = req.query.limit === undefined ? 25 : Number(req.query.limit);
        const auditStatus = req.query.audit_status || null;

        if (!Number.isSafeInteger(page) || page < 1 ||
            !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ error: 'Valid pagination parameters are required.' });
        }
        if (auditStatus !== null &&
            !['Pending AP Audit', 'Audit Passed', 'Discrepancy Flagged'].includes(auditStatus)) {
            return res.status(400).json({ error: 'Invalid AP audit status.' });
        }

        const countParams = [tenantId];
        let auditFilter = '';
        if (auditStatus) {
            countParams.push(auditStatus);
            auditFilter = ` AND ap_audit_status = $2`;
        }

        const where = `tenant_id = $1 AND status = 'Reconciled'${auditFilter}`;
        const listParams = [tenantId, ...(auditStatus ? [auditStatus] : []), limit, (page - 1) * limit];
        const limitPlaceholder = auditStatus ? '$3' : '$2';
        const offsetPlaceholder = auditStatus ? '$4' : '$3';

        const [countResult, voucherResult] = await Promise.all([
            pool.query(`SELECT COUNT(*)::int AS total FROM petty_cash_vouchers WHERE ${where}`, countParams),
            pool.query(
                `SELECT id, tenant_id, voucher_no, requested_by, approved_by, ap_audited_by, status,
                        ap_audit_status, ap_audit_notes, ap_audited_at, posted_to_ap_bill_id,
                        amount_requested, amount_disbursed, actual_spent, change_returned,
                        etims_cu_invoice_no, receipt_verified, department_source, purpose,
                        items_requested, items_bought, created_at
                 FROM petty_cash_vouchers
                 WHERE ${where}
                 ORDER BY created_at DESC, id DESC
                 LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
                listParams
            )
        ]);

        const purchaseLines = await loadPurchaseLines(pool, voucherResult.rows.map((voucher) => voucher.id));
        const vouchers = voucherResult.rows.map((voucher) => {
            const lines = purchaseLines.get(Number(voucher.id));
            return {
                ...voucher,
                requested_purchase_items: lines?.requested || [],
                actual_purchase_items: lines?.actual || []
            };
        });

        res.json({
            vouchers,
            total: countResult.rows[0].total,
            page,
            limit
        });
    } catch (error) {
        console.error('Failed to list reconciled petty cash vouchers:', error);
        res.status(500).json({ error: 'Failed to load reconciled petty cash vouchers.' });
    }
});

router.get('/reconciled-petty-cash/:id/review', async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT * FROM petty_cash_vouchers WHERE id = $1 AND tenant_id = $2`,
            [req.params.id, tenantId]
        );
        if (!result.rows.length) {
            return res.status(404).json({ error: 'Petty cash voucher not found.' });
        }
        const voucher = result.rows[0];
        const purchaseLines = await loadPurchaseLines(pool, [voucher.id]);
        const lines = purchaseLines.get(Number(voucher.id));
        const discrepancies = comparePurchaseItems(lines?.requested || [], lines?.actual || []);

        res.json({
            voucher,
            requested_purchase_items: lines?.requested || [],
            actual_purchase_items: lines?.actual || [],
            discrepancies
        });
    } catch (error) {
        console.error('Failed to review petty cash voucher:', error);
        res.status(500).json({ error: 'Failed to review petty cash voucher.' });
    }
});

router.put('/reconciled-petty-cash/:id/actual-items', async (req, res) => {
    const client = await pool.connect();
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);

        await client.query('BEGIN');
        const voucherResult = await client.query(
            `SELECT id, status FROM petty_cash_vouchers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [req.params.id, tenantId]
        );
        if (!voucherResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Petty cash voucher not found.' });
        }
        if (voucherResult.rows[0].status !== 'Reconciled') {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Actual purchases can only be recorded for reconciled vouchers.' });
        }
        if (!Array.isArray(req.body?.items)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'items must be an array.' });
        }

        for (const item of req.body.items) {
            if (!item || typeof item.item_name !== 'string' || !item.item_name.trim()) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Every actual item requires an item name.' });
            }
            const quantity = Number(item.actual_quantity);
            const price = Number(item.actual_unit_price);
            if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Actual item quantity and price are invalid.' });
            }
            if (item.requested_item_id != null &&
                (!Number.isSafeInteger(Number(item.requested_item_id)) || Number(item.requested_item_id) < 1)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Invalid requested item reference.' });
            }
        }

        await client.query(
            `DELETE FROM petty_cash_actual_items WHERE voucher_id = $1 AND tenant_id = $2`,
            [req.params.id, tenantId]
        );

        for (const item of req.body.items) {
            await client.query(
                `INSERT INTO petty_cash_actual_items
                 (tenant_id, voucher_id, requested_item_id, item_name, actual_quantity, actual_unit_price, supplier_name, recorded_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                    tenantId,
                    req.params.id,
                    item.requested_item_id == null ? null : Number(item.requested_item_id),
                    item.item_name.trim(),
                    Number(item.actual_quantity),
                    Number(item.actual_unit_price),
                    typeof item.supplier_name === 'string' ? item.supplier_name.trim() : '',
                    req.user.id
                ]
            );
        }

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'PETTY_CASH_ACTUAL_ITEMS_SAVED',
            entityType: 'petty_cash_vouchers',
            entityId: req.params.id,
            reason: 'Updated actual purchase items for AP audit',
            payload: { item_count: req.body.items.length }
        });

        await client.query('COMMIT');
        res.json({ message: 'Actual purchase items saved.', item_count: req.body.items.length });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Failed to save actual petty cash items:', error);
        res.status(500).json({ error: 'Failed to save actual purchase items.' });
    } finally {
        client.release();
    }
});

router.patch('/reconciled-petty-cash/:id/review', async (req, res) => {
    const client = await pool.connect();
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const auditStatus = req.body?.ap_audit_status;

        if (!['Audit Passed', 'Discrepancy Flagged'].includes(auditStatus)) {
            return res.status(400).json({ error: 'AP audit status must be Audit Passed or Discrepancy Flagged.' });
        }
        if (auditStatus === 'Discrepancy Flagged' &&
            (!req.body.ap_audit_notes || !String(req.body.ap_audit_notes).trim())) {
            return res.status(400).json({ error: 'A discrepancy explanation is required.' });
        }

        await client.query('BEGIN');
        const voucherResult = await client.query(
            `SELECT * FROM petty_cash_vouchers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [req.params.id, tenantId]
        );
        if (!voucherResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Petty cash voucher not found.' });
        }
        const voucher = voucherResult.rows[0];
        if (voucher.status !== 'Reconciled') {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Only reconciled petty cash vouchers can pass AP audit.' });
        }

        if (auditStatus === 'Audit Passed' &&
            (!voucher.receipt_verified || !String(voucher.etims_cu_invoice_no || '').trim())) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'A verified eTIMS CU invoice is required for Audit Passed.' });
        }

        if (auditStatus === 'Audit Passed') {
            const purchaseLines = await loadPurchaseLines(client, [voucher.id]);
            const lines = purchaseLines.get(Number(voucher.id));
            const discrepancies = comparePurchaseItems(lines?.requested || [], lines?.actual || []);
            if (discrepancies.length) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    error: 'Planned versus actual purchase discrepancies must be resolved.',
                    discrepancies
                });
            }
        }

        const updated = await client.query(
            `UPDATE petty_cash_vouchers
             SET ap_audit_status = $1, ap_audit_notes = $2, ap_audited_by = $3, ap_audited_at = CURRENT_TIMESTAMP
             WHERE id = $4 AND tenant_id = $5
             RETURNING *`,
            [auditStatus, req.body.ap_audit_notes || null, req.user.id, req.params.id, tenantId]
        );

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'PETTY_CASH_AP_AUDIT_REVIEWED',
            entityType: 'petty_cash_vouchers',
            entityId: req.params.id,
            reason: req.body.ap_audit_notes || `Marked ${auditStatus}`,
            payload: { ap_audit_status: auditStatus, voucher_no: voucher.voucher_no }
        });

        await client.query('COMMIT');
        res.json({ message: `Petty cash voucher marked ${auditStatus}.`, voucher: updated.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Failed to review petty cash voucher:', error);
        res.status(500).json({ error: 'Failed to update AP audit status.' });
    } finally {
        client.release();
    }
});

router.post('/reconciled-petty-cash/:id/link-ap-bill', async (req, res) => {
    const client = await pool.connect();
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);

        await client.query('BEGIN');
        const voucherResult = await client.query(
            `SELECT * FROM petty_cash_vouchers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [req.params.id, tenantId]
        );
        if (!voucherResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Petty cash voucher not found.' });
        }
        const voucher = voucherResult.rows[0];
        if (voucher.status !== 'Reconciled' || voucher.ap_audit_status !== 'Audit Passed') {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Only audit-passed reconciled vouchers can be posted to AP.' });
        }
        if (voucher.posted_to_ap_bill_id) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'This petty cash voucher is already linked to an AP bill.' });
        }
        if (req.body?.expense_type && !['Repairs', 'Tyres', 'Fuel', 'Other'].includes(req.body.expense_type)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Invalid expense type.' });
        }

        const billNo = `PC-${voucher.voucher_no}`;
        const billAmount = Number(voucher.actual_spent || 0);
        const supplierName = typeof req.body?.supplier_name === 'string' ? req.body.supplier_name.trim() : '';
        if (!supplierName) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Supplier name is required.' });
        }

        const bill = await client.query(
            `INSERT INTO accounts_payable
             (tenant_id, bill_no, supplier_name, department_source, expense_type, etims_invoice_no,
              currency, bill_amount, amount_paid, status, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,'KES',$7,$7,'Paid',$8)
             RETURNING *`,
            [
                tenantId,
                billNo,
                supplierName,
                voucher.department_source || 'GENERAL',
                req.body.expense_type || 'Other',
                voucher.etims_cu_invoice_no,
                billAmount,
                req.user.id
            ]
        );

        await client.query(
            `UPDATE petty_cash_vouchers
             SET posted_to_ap_bill_id = $1
             WHERE id = $2 AND tenant_id = $3`,
            [bill.rows[0].id, voucher.id, tenantId]
        );

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user.id,
            actorRoles,
            action: 'PETTY_CASH_LINKED_TO_AP_BILL',
            entityType: 'accounts_payable',
            entityId: bill.rows[0].id,
            reason: `Linked petty cash voucher ${voucher.voucher_no}`,
            payload: { voucher_id: voucher.id, bill_no: billNo, bill_amount: billAmount, supplier_name: supplierName }
        });

        await client.query('COMMIT');
        res.status(201).json({
            message: `Petty cash voucher ${voucher.voucher_no} posted to AP bill ${billNo}.`,
            bill: bill.rows[0]
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (error?.code === '23505') {
            return res.status(409).json({ error: 'This petty cash voucher or AP bill is already linked.' });
        }
        console.error('Failed to link petty cash voucher to AP:', error);
        res.status(500).json({ error: 'Failed to post petty cash voucher to AP.' });
    } finally {
        client.release();
    }
});

module.exports = router;