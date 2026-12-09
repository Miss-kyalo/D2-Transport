const ExcelJS = require('exceljs');
const { computeFixedMonthlyPayroll } = require('./payrollAndCutoffRules');

function unwrapCellValue(val) {
    if (val === null || val === undefined) return val;
    if (typeof val === 'object') {
        if (val.error) return NaN;
        if (Object.prototype.hasOwnProperty.call(val, 'result')) {
            return val.result;
        }
        if (Array.isArray(val.richText)) {
            return val.richText.map((part) => part.text || '').join('');
        }
        if (typeof val.text === 'string') {
            return val.text;
        }
    }
    return val;
}

function toFiniteNumber(val, fallback = 0) {
    const unwrapped = unwrapCellValue(val);
    if (unwrapped === null || unwrapped === undefined || String(unwrapped).trim() === '') {
        return fallback;
    }
    const num = Number(unwrapped);
    return Number.isFinite(num) ? num : fallback;
}

async function exportPayrollCyclesToExcelBuffer(cycles = []) {
    const safeCycles = Array.isArray(cycles) ? cycles : [];
    const formattedRows = safeCycles.map((c) => ({
        user_id: c.user_id,
        period_month: c.period_month,
        basic_pay: toFiniteNumber(c.basic_pay, 0),
        housing_allowance: toFiniteNumber(c.housing_allowance, 0),
        paid_off_days_amount: toFiniteNumber(c.paid_off_days_amount, 0),
        gross_pay: toFiniteNumber(c.gross_pay, 0),
        statutory_deductions: toFiniteNumber(c.statutory_deductions, 0),
        salary_advance_deduction: toFiniteNumber(c.salary_advance_deduction, 0),
        net_pay: toFiniteNumber(c.net_pay, 0),
        payslip_signed: Boolean(c.payslip_signed_at),
        consent_signed: Boolean(c.consent_signed_at)
    }));

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Payroll');
    const columns = [
        'user_id', 'period_month', 'basic_pay', 'housing_allowance', 'paid_off_days_amount',
        'gross_pay', 'statutory_deductions', 'salary_advance_deduction', 'net_pay',
        'payslip_signed', 'consent_signed'
    ];
    if (formattedRows.length === 0) {
        worksheet.addRow(columns);
    } else {
        worksheet.columns = columns.map((key) => ({ header: key, key }));
        worksheet.addRows(formattedRows);
    }
    return workbook.xlsx.writeBuffer();
}

async function parsePayrollExcelBuffer(fileBuffer, periodMonth) {
    if (!fileBuffer) return [];
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(fileBuffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) return [];

    const headers = {};
    worksheet.getRow(1).eachCell((cell, columnNumber) => {
        const headerName = String(unwrapCellValue(cell.value) || '').trim();
        if (headerName) headers[headerName] = columnNumber;
    });

    const rawRows = [];
    worksheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const raw = {};
        for (const [key, columnNumber] of Object.entries(headers)) {
            raw[key] = unwrapCellValue(row.getCell(columnNumber).value);
        }
        rawRows.push(raw);
    });

    return rawRows
        .filter((row) => row.user_id !== undefined && row.user_id !== null && String(row.user_id).trim() !== '')
        .map((row) => {
            const userId = Number(row.user_id);
            if (!Number.isInteger(userId) || userId <= 0) {
                throw new Error(`Invalid user_id in payroll import: ${String(row.user_id)}`);
            }
            const resolvedMonth = String(row.period_month || periodMonth || '').trim();
            if (!resolvedMonth) {
                throw new Error('period_month is required for payroll import');
            }
            const calc = computeFixedMonthlyPayroll({
                basicPay: toFiniteNumber(row.basic_pay, 0),
                housingAllowance: toFiniteNumber(row.housing_allowance, 0),
                paidOffDaysAmount: toFiniteNumber(row.paid_off_days_amount, 0),
                statutoryDeductions: toFiniteNumber(row.statutory_deductions, 0),
                salaryAdvanceDeduction: toFiniteNumber(row.salary_advance_deduction, 0)
            });
            return {
                user_id: userId,
                period_month: resolvedMonth,
                ...calc
            };
        });
}

function buildQuickBooksSyncBatch({ tenantId, periodMonth, invoices = [], bills = [], vouchers = [] } = {}) {
    const cleanTenantId = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!cleanTenantId) {
        throw new Error('tenantId is required to build QuickBooks sync batch');
    }
    const cleanPeriodMonth = typeof periodMonth === 'string' ? periodMonth.trim() : '';
    if (!cleanPeriodMonth) {
        throw new Error('periodMonth is required to build QuickBooks sync batch');
    }

    return {
        tenant_id: cleanTenantId,
        period_month: cleanPeriodMonth,
        requires_human_confirmation: true,
        entries: [
            ...(Array.isArray(invoices) ? invoices : []).map((inv) => ({
                kind: 'AR_INVOICE',
                external_ref: `INV-${inv.id}`,
                amount_kes: toFiniteNumber(inv.amount_kes, 0),
                status: inv.status
            })),
            ...(Array.isArray(bills) ? bills : []).map((bill) => ({
                kind: 'AP_FUEL_OR_PROCUREMENT',
                external_ref: bill.lpo_number || `BILL-${bill.id}`,
                amount_kes: toFiniteNumber(bill.invoice_amount_kes ?? bill.total_lpo_cost, 0),
                discrepancy_flagged: Boolean(bill.discrepancy_flagged)
            })),
            ...(Array.isArray(vouchers) ? vouchers : []).map((v) => ({
                kind: 'MILEAGE_PETTY_CASH_VOUCHER',
                external_ref: v.voucher_number,
                amount_kes: toFiniteNumber(v.total_amount_kes, 0),
                release_status: v.release_status
            }))
        ]
    };
}

module.exports = {
    exportPayrollCyclesToExcelBuffer,
    parsePayrollExcelBuffer,
    buildQuickBooksSyncBatch
};