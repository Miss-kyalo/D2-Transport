const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { SUPPORTED_DOMAINS } = require('../utils/reconciliationAiAdapter');
const { reconcileDomainRecords } = require('../utils/domainReconciliation');
const {
  stripRestrictedFinanceFields,
  writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const MAX_PAYLOAD_ROWS = 500;
const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

const ALLOWED_STATUSES = new Set([
  'Reconciled',
  'FlaggedForReview',
  'MatchedPendingVerification',
  'NeedsApproval',
  'HeldPendingSignatures'
]);

function requireRoles(...allowedRoles) {
  const allowed = new Set(allowedRoles.map((r) => String(r).toLowerCase()));
  return (req, res, next) => {
    const roles = Array.isArray(req.userRoles)
      ? req.userRoles
      : [req.user?.role].filter(Boolean);
    if (!roles.some((r) => allowed.has(String(r).toLowerCase()))) {
      return res.status(403).json({ error: 'Forbidden: insufficient role privileges.' });
    }
    return next();
  };
}

function resolveTenantId(req) {
  if (req.user?.tenant_id) return req.user.tenant_id;
  if (req.tenantId) return req.tenantId;
  return 'default_tenant';
}

function normalizePeriodMonth(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 7);
  return MONTH_REGEX.test(trimmed) ? trimmed : null;
}

async function loadDomainRecordsFromDb(domain, tenantId, periodMonth) {
  if (domain === 'fuel') {
    const params = [tenantId];
    let sql = `SELECT * FROM fuel_statements WHERE tenant_id = $1`;
    if (periodMonth) {
      params.push(periodMonth);
      sql += ` AND fuel_date IS NOT NULL AND TO_CHAR(fuel_date::date, 'YYYY-MM') = $2`;
    }
    sql += ` ORDER BY id ASC LIMIT 200`;
    return (await pool.query(sql, params)).rows;
  }

  if (domain === 'petty_cash') {
    const params = [tenantId];
    let sql = `SELECT * FROM petty_cash_vouchers WHERE tenant_id = $1`;
    if (periodMonth) {
      params.push(periodMonth);
      sql += ` AND TO_CHAR(created_at, 'YYYY-MM') = $2`;
    }
    sql += ` ORDER BY id DESC LIMIT 200`;
    return (await pool.query(sql, params)).rows;
  }

  if (domain === 'inventory') {
    const { rows } = await pool.query(
      `SELECT id, sku, part_name, oem_number, qty_on_hand, qty_reserved,
              (qty_on_hand - qty_reserved) AS qty_available
       FROM inventory_items WHERE tenant_id = $1 ORDER BY id ASC LIMIT 200`,
      [tenantId]
    );
    return rows;
  }

  if (domain === 'payroll_statutory') {
    const params = [tenantId];
    let sql = `
      SELECT id,
             period_month,
             COALESCE(statutory_deductions, 0) AS statutory_deductions,
             COALESCE(statutory_paid_kes, statutory_remitted_kes, 0) AS statutory_paid_kes,
             statutory_paid_kes,
             statutory_remitted_kes,
             payslip_signed,
             consent_signed,
             status
      FROM payroll_cycles
      WHERE tenant_id = $1
    `;
    if (periodMonth) {
      params.push(periodMonth);
      sql += ` AND period_month = $2`;
    }
    sql += ` ORDER BY id ASC LIMIT 200`;
    return (await pool.query(sql, params)).rows;
  }

  if (domain === 'ar_quickbooks') {
    const params = [tenantId];
    let sql = `SELECT * FROM ar_invoices WHERE tenant_id = $1`;
    if (periodMonth) {
      params.push(periodMonth);
      sql += ` AND TO_CHAR(created_at, 'YYYY-MM') = $2`;
    }
    sql += ` ORDER BY id DESC LIMIT 200`;
    try {
      return (await pool.query(sql, params)).rows;
    } catch {
      return [];
    }
  }

  if (domain === 'containers_garage') {
    const params = [tenantId];
    let sql = `SELECT * FROM garage_job_cards WHERE tenant_id = $1`;
    if (periodMonth) {
      params.push(periodMonth);
      sql += ` AND TO_CHAR(created_at, 'YYYY-MM') = $2`;
    }
    sql += ` ORDER BY id DESC LIMIT 200`;
    try {
      return (await pool.query(sql, params)).rows;
    } catch {
      return [];
    }
  }

  return [];
}

async function persistConfirmedRow(client, domain, tenantId, item) {
  const rowId = Number(item.id);
  if (!Number.isInteger(rowId) || rowId <= 0) return false;

  const status = ALLOWED_STATUSES.has(item.reconciliation_status)
    ? item.reconciliation_status
    : item.discrepancy_flagged
      ? 'FlaggedForReview'
      : 'Reconciled';

  const notes = typeof item.discrepancy_notes === 'string'
    ? item.discrepancy_notes.slice(0, 1000)
    : null;
  const aiSuggestion = typeof item.ai_suggestion === 'string'
    ? item.ai_suggestion.slice(0, 500)
    : null;
  const aiConfidence = Number.isFinite(Number(item.ai_confidence))
    ? Math.max(0, Math.min(1, Number(item.ai_confidence)))
    : null;

  if (domain === 'fuel') {
    const res = await client.query(
      `UPDATE fuel_statements
       SET reconciliation_status = $1,
           discrepancy_flagged = $2,
           discrepancy_notes = $3,
           ai_assisted = $4,
           ai_confidence = $5,
           ai_suggestion = $6,
           updated_at = NOW()
       WHERE id = $7 AND tenant_id = $8`,
      [
        status,
        Boolean(item.discrepancy_flagged),
        notes,
        Boolean(item.ai_assisted),
        aiConfidence,
        aiSuggestion,
        rowId,
        tenantId
      ]
    );
    return res.rowCount > 0;
  }

  if (domain === 'petty_cash') {
    const res = await client.query(
      `UPDATE petty_cash_vouchers
       SET reconciliation_status = $1,
           discrepancy_notes = COALESCE($2, discrepancy_notes)
       WHERE id = $3 AND tenant_id = $4`,
      [status, notes, rowId, tenantId]
    );
    return res.rowCount > 0;
  }

  if (domain === 'payroll_statutory') {
    const res = await client.query(
      `UPDATE payroll_cycles
       SET reconciliation_status = $1
       WHERE id = $2 AND tenant_id = $3`,
      [status, rowId, tenantId]
    );
    return res.rowCount > 0;
  }

  return false;
}

// 1. Preview AI reconciliation (never mutates database)
router.post(
  '/:domain',
  requireRoles('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'Storekeeper', 'HR'),
  async (req, res) => {
    const domain = String(req.params.domain || '').trim();
    if (!SUPPORTED_DOMAINS.has(domain)) {
      return res.status(400).json({
        error: `Unsupported domain "${domain}". Allowed: ${Array.from(SUPPORTED_DOMAINS).join(', ')}`
      });
    }

    if (req.body?.rows !== undefined && !Array.isArray(req.body.rows)) {
      return res.status(400).json({ error: 'rows must be an array when provided.' });
    }

    try {
      const tenantId = resolveTenantId(req);
      const actorRoles = req.userRoles || (req.user?.role ? [req.user.role] : []);
      const periodMonth = normalizePeriodMonth(req.body?.period_month);
      const records = Array.isArray(req.body?.rows)
        ? req.body.rows.slice(0, MAX_PAYLOAD_ROWS)
        : await loadDomainRecordsFromDb(domain, tenantId, periodMonth);

      const aiAssistFn = typeof req.app?.locals?.reconciliationAiAssistFn === 'function'
        ? req.app.locals.reconciliationAiAssistFn
        : null;

      const result = await reconcileDomainRecords(domain, records, { aiAssistFn });
      return res.status(200).json({
        ...result,
        rows: stripRestrictedFinanceFields(result.rows, actorRoles)
      });
    } catch (err) {
      console.error(`AI reconcile failed for domain ${domain}:`, err);
      return res.status(500).json({ error: 'Failed to run AI reconciliation.' });
    }
  }
);

// 2. Explicit Human-Confirmation Commit Endpoint
router.post(
  '/:domain/confirm',
  requireRoles('Admin', 'Boss', 'Accounts_Payable', 'FleetManager', 'Storekeeper', 'HR'),
  async (req, res) => {
    const domain = String(req.params.domain || '').trim();
    if (!SUPPORTED_DOMAINS.has(domain)) {
      return res.status(400).json({
        error: `Unsupported domain "${domain}". Allowed: ${Array.from(SUPPORTED_DOMAINS).join(', ')}`
      });
    }

    if (req.body?.confirmed !== true) {
      return res.status(400).json({
        error: 'Explicit human confirmation (confirmed: true) is required before saving reconciled rows.'
      });
    }

    if (!Array.isArray(req.body?.rows) || req.body.rows.length === 0) {
      return res.status(400).json({ error: 'rows must be a non-empty array.' });
    }

    const tenantId = resolveTenantId(req);
    const actorRoles = req.userRoles || (req.user?.role ? [req.user.role] : []);
    const rowsToCommit = req.body.rows.slice(0, MAX_PAYLOAD_ROWS);

    for (const row of rowsToCommit) {
      if (row.discrepancy_flagged && row.reconciliation_status === 'Reconciled') {
        const overrideNote = typeof row.human_override_note === 'string' ? row.human_override_note.trim() : '';
        if (overrideNote.length < 5) {
          return res.status(400).json({
            error: `Row ${row.row_key || row.id || ''} has a flagged discrepancy and requires a human_override_note (min 5 chars) to mark as Reconciled.`
          });
        }
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let updatedCount = 0;

      for (const item of rowsToCommit) {
        const updated = await persistConfirmedRow(client, domain, tenantId, item);
        if (updated) updatedCount += 1;
      }

      await writeAuditLog(client, {
        tenantId,
        actorId: req.user?.id || null,
        actorRoles,
        action: 'AI_RECONCILIATION_CONFIRMED',
        entityType: `reconciliation_${domain}`,
        entityId: normalizePeriodMonth(req.body?.period_month),
        reason: typeof req.body?.confirmation_note === 'string' ? req.body.confirmation_note.trim().slice(0, 300) : null,
        payload: {
          domain,
          submitted_count: rowsToCommit.length,
          updated_count: updatedCount
        }
      });

      await client.query('COMMIT');
      return res.status(200).json({
        domain,
        confirmed: true,
        updated_count: updatedCount
      });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`Confirm AI reconciliation failed for domain ${domain}:`, err);
      return res.status(500).json({ error: 'Failed to persist confirmed reconciliation rows.' });
    } finally {
      client.release();
    }
  }
);

module.exports = router;