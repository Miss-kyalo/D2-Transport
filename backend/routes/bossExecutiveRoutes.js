const express = require('express');
const pool = require('../config/db');
const { requireAnyDomainRole, writeAuditLog } = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

const WHY_IT_MATTERS_LIBRARY = {
    tax_efficiency: {
        title: 'Why It Matters: Tax Efficiency',
        vibe: 'Taxes are mandatory—accidental overpaying or last-minute filing panic is optional.',
        impact: 'Missing receipts, unverified records, or unclosed months past the 5th distort true earnings and lock up cash.',
        risk_vs_advantage: 'Risk: Paying tax on phantom profit or losing valid deductions. Advantage: Clean cash planning and audit-ready records.',
        next_move: 'Clear overdue period-close items first, resolve reconciliation mismatches, and lock the month on schedule.'
    },
    growth_efficiency: {
        title: 'Why It Matters: Growth Efficiency',
        vibe: 'Growing top-line volume while fuel, dwell, or deadhead costs eat the gains is a treadmill, not growth.',
        impact: 'Shows whether corridor and operational expansion produces healthier revenue per unit of effort and fuel.',
        risk_vs_advantage: 'Risk: Scaling busy routes with thin or negative cash yield. Advantage: Compounding capacity where growth strengthens cash.',
        next_move: 'Inspect historical efficiency trends by period and reallocate capacity toward high-yield corridors.'
    },
    customer_retention: {
        title: 'Why It Matters: Customer Retention',
        vibe: 'Keeping a trusted shipper or client is far cheaper and steadier than constantly chasing replacements.',
        impact: 'Reflects repeat contract stability, on-time delivery, and how quickly billing or trip issues are resolved.',
        risk_vs_advantage: 'Risk: Quiet churn from unresolved delays or invoice friction. Advantage: Predictable recurring cash flow.',
        next_move: 'Review retention history alongside open client disputes and turnaround bottlenecks.'
    },
    capital_discipline: {
        title: 'Why It Matters: Capital Discipline',
        vibe: 'Cash flow and debt coverage decide whether a business owns its future or answers to emergencies.',
        impact: 'Tracks how comfortably cash flow covers short-term and long-term debt obligations without starving operations.',
        risk_vs_advantage: 'Risk: Over-leveraging or letting short-term debt squeeze working cash. Advantage: Safe runway and strong negotiating power.',
        next_move: 'Check upcoming short-term vs. long-term debt due dates and review historical coverage ratios.'
    }
};

async function countOpenIncidents(tenantId) {
    const res = await pool.query(
        `SELECT COUNT(*)::int AS open_incidents FROM trip_incidents WHERE tenant_id = $1 AND resolved_at IS NULL`,
        [tenantId]
    );
    return Number(res.rows[0]?.open_incidents || 0);
}

router.get('/executive-health', requireAnyDomainRole('Admin', 'Boss', 'Accounts_Receivable', 'Auditor'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const periodMonth = req.query.period_month || new Date().toISOString().slice(0, 7);

        if (typeof periodMonth !== 'string' || !/^\d{4}-\d{2}$/.test(periodMonth)) {
            return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
        }

        const [invoicesRes, lposRes, vouchersRes, statutoryRes, openIncidentsCount] = await Promise.all([
            pool.query(
                `SELECT COALESCE(SUM(amount_kes), 0) AS total_sales,
                        COALESCE(SUM(CASE WHEN status != 'Paid' THEN amount_kes ELSE 0 END), 0) AS open_ar
                 FROM invoices WHERE tenant_id = $1`,
                [tenantId]
            ),
            pool.query(
                `SELECT COALESCE(SUM(COALESCE(invoice_amount_kes, total_lpo_cost)), 0) AS total_purchases,
                        COUNT(*) FILTER (WHERE discrepancy_flagged = TRUE) AS fuel_discrepancies
                 FROM fuel_lpos WHERE tenant_id = $1`,
                [tenantId]
            ),
            pool.query(
                `SELECT COUNT(*) FILTER (WHERE release_status != 'Released') AS held_vouchers
                 FROM mileage_petty_cash_vouchers WHERE tenant_id = $1`,
                [tenantId]
            ),
            pool.query(
                `SELECT COUNT(*) AS total_statutory,
                        COUNT(*) FILTER (WHERE period_date_matches = TRUE AND narrative_matches = TRUE) AS verified_statutory
                 FROM statutory_remittances WHERE tenant_id = $1 AND period_month = $2`,
                [tenantId, periodMonth]
            ),
            countOpenIncidents(tenantId)
        ]);

        const monthlySales = Number(invoicesRes.rows[0]?.total_sales || 0);
        const monthlyPurchases = Number(lposRes.rows[0]?.total_purchases || 0);
        const vatPayableEstimate = Number((monthlySales * 0.16 - monthlyPurchases * 0.16).toFixed(2));
        const cashFlowNet = Number((monthlySales - monthlyPurchases).toFixed(2));
        const profitabilityAmount = Number((monthlySales - monthlyPurchases).toFixed(2));

        res.json({
            tenant_id: tenantId,
            period_month: periodMonth,
            monthly_financial_health: {
                monthly_sales: monthlySales,
                monthly_purchases: monthlyPurchases,
                vat_payable: Math.max(0, vatPayableEstimate),
                short_term_debt_due: Number(req.query.short_term_debt_due || 0),
                long_term_debt_due: Number(req.query.long_term_debt_due || 0),
                cash_flow: cashFlowNet,
                profitability: profitabilityAmount,
                open_ar: Number(invoicesRes.rows[0]?.open_ar || 0)
            },
            strategic_kpis: {
                growth_efficiency: {
                    label: 'Growth Efficiency',
                    clickable_history_url: '/api/boss-executive/kpis/growth_efficiency/history',
                    why_it_matters: WHY_IT_MATTERS_LIBRARY.growth_efficiency
                },
                customer_retention: {
                    label: 'Customer Retention',
                    clickable_history_url: '/api/boss-executive/kpis/customer_retention/history',
                    why_it_matters: WHY_IT_MATTERS_LIBRARY.customer_retention
                },
                capital_discipline: {
                    label: 'Capital Discipline',
                    clickable_history_url: '/api/boss-executive/kpis/capital_discipline/history',
                    why_it_matters: WHY_IT_MATTERS_LIBRARY.capital_discipline
                }
            },
            legal_and_compliance: {
                statutory_summary: {
                    label: 'Statutory',
                    clickable_breakdown_url: `/api/boss-executive/statutory?period_month=${encodeURIComponent(periodMonth)}`,
                    total_items: Number(statutoryRes.rows[0]?.total_statutory || 0),
                    verified_items: Number(statutoryRes.rows[0]?.verified_statutory || 0)
                },
                fuel_discrepancies_count: Number(lposRes.rows[0]?.fuel_discrepancies || 0),
                held_mileage_vouchers_count: Number(vouchersRes.rows[0]?.held_vouchers || 0)
            },
            people_and_safety: {
                open_incidents: openIncidentsCount
            }
        });
    } catch (err) {
        next(err);
    }
});

router.get('/statutory', requireAnyDomainRole('Admin', 'Boss', 'Accounts_Receivable', 'Auditor'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const periodMonth = req.query.period_month || new Date().toISOString().slice(0, 7);

        if (typeof periodMonth !== 'string' || !/^\d{4}-\d{2}$/.test(periodMonth)) {
            return res.status(400).json({ error: 'period_month must be in YYYY-MM format.' });
        }

        const result = await pool.query(
            `SELECT id, period_month, statutory_type, amount_kes, payment_date,
                    payment_narrative, receipt_file_url, period_date_matches,
                    narrative_matches, verified_at
             FROM statutory_remittances
             WHERE tenant_id = $1 AND period_month = $2
             ORDER BY statutory_type ASC`,
            [tenantId, periodMonth]
        );
        res.json({ period_month: periodMonth, items: result.rows });
    } catch (err) {
        next(err);
    }
});

router.get('/kpis/:metricKey/history', requireAnyDomainRole('Admin', 'Boss', 'Accounts_Receivable', 'Auditor'), async (req, res, next) => {
    try {
        const { metricKey } = req.params;
        if (!['growth_efficiency', 'customer_retention', 'capital_discipline'].includes(metricKey)) {
            return res.status(404).json({ error: 'Unknown KPI metric.' });
        }
        const tenantId = resolveTenant(req);
        const rows = await pool.query(
            `SELECT TO_CHAR(issued_date, 'YYYY-MM') AS period_month,
                    COALESCE(SUM(amount_kes), 0) AS total_billed
             FROM invoices
             WHERE tenant_id = $1
             GROUP BY TO_CHAR(issued_date, 'YYYY-MM')
             ORDER BY period_month DESC
             LIMIT 12`,
            [tenantId]
        );
        res.json({
            metric_key: metricKey,
            why_it_matters: WHY_IT_MATTERS_LIBRARY[metricKey],
            history: rows.rows
        });
    } catch (err) {
        next(err);
    }
});

router.get('/why-it-matters/:topicKey', requireAnyDomainRole('Admin', 'Boss', 'Accounts_Receivable', 'Auditor'), (req, res) => {
    const topic = WHY_IT_MATTERS_LIBRARY[req.params.topicKey];
    if (!topic) {
        return res.status(404).json({ error: 'Topic not found.' });
    }
    res.json(topic);
});

router.post('/decision-memory', requireAnyDomainRole('Admin', 'Boss'), async (req, res, next) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { topic_key, context_ref, decision_summary, rationale } = req.body || {};

        if (!topic_key || !decision_summary || !rationale) {
            return res.status(400).json({ error: 'topic_key, decision_summary, and rationale are required.' });
        }
        const inserted = await pool.query(
            `INSERT INTO boss_decision_memory (tenant_id, topic_key, context_ref, decision_summary, rationale, created_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING *`,
            [tenantId, topic_key, context_ref || null, decision_summary, rationale, req.user.id]
        );
        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'CREATE_DECISION_MEMORY',
            entityType: 'boss_decision_memory',
            entityId: inserted.rows[0].id,
            reason: rationale,
            payload: { topic_key, context_ref: context_ref || null }
        });
        res.status(201).json(inserted.rows[0]);
    } catch (err) {
        next(err);
    }
});

module.exports = router;