const ExcelJS = require('exceljs');
const { computeFixedMonthlyPayroll } = require('./payrollAndCutoffRules');

async function exportPayrollCyclesToExcelBuffer(cycles = []) {
    const formattedRows = cycles.map((c) => ({
        user_id: c.user_id,
        period_month: c.period_month,
        basic_pay: Number(c.basic_pay || 0),
        housing_allowance: Number(c.housing_allowance || 0),
        paid_off_days_amount: Number(c.paid_off_days_amount || 0),
        gross_pay: Number(c.gross_pay || 0),
        statutory_deductions: Number(c.statutory_deductions || 0),
        salary_advance_deduction: Number(c.salary_advance_deduction || 0),
        net_pay: Number(c.net_pay || 0),
        payslip_signed: Boolean(c.payslip_signed_at),
        consent_signed: Boolean(c.consent_signed_at)
    }));

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Payroll');
    if (formattedRows.length === 0) {
        worksheet.addRow([
            'user_id', 'period_month', 'basic_pay', 'housing_allowance', 'paid_off_days_amount',
            'gross_pay', 'statutory_deductions', 'salary_advance_deduction', 'net_pay',
            'payslip_signed', 'consent_signed'
        ]);
    } else {
        worksheet.columns = Object.keys(formattedRows[0]).map((key) => ({ header: key, key }));
        worksheet.addRows(formattedRows);
    }
    return workbook.xlsx.writeBuffer();
}

async function parsePayrollExcelBuffer(fileBuffer, periodMonth) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(fileBuffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) return [];

    const headers = {};
    worksheet.getRow(1).eachCell((cell, columnNumber) => {
        headers[String(cell.value || '').trim()] = columnNumber;
    });
    const rawRows = [];
    worksheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const raw = {};
        for (const [key, columnNumber] of Object.entries(headers)) {
            raw[key] = row.getCell(columnNumber).value;
        }
        rawRows.push(raw);
    });

    return rawRows
        .filter((row) => row.user_id !== undefined && row.user_id !== null && String(row.user_id).trim() !== '')
        .map((row) => {
            const calc = computeFixedMonthlyPayroll({
                basicPay: row.basic_pay,
                housingAllowance: row.housing_allowance,
                paidOffDaysAmount: row.paid_off_days_amount,
                statutoryDeductions: row.statutory_deductions,
                salaryAdvanceDeduction: row.salary_advance_deduction
            });
            return {
                user_id: Number(row.user_id),
                period_month: String(row.period_month || periodMonth),
                ...calc
            };
        });
}

function buildQuickBooksSyncBatch({ tenantId, periodMonth, invoices = [], bills = [], vouchers = [] }) {
    return {
        tenant_id: tenantId,
        period_month: periodMonth,
        requires_human_confirmation: true,
        entries: [
            ...invoices.map((inv) => ({
                kind: 'AR_INVOICE',
                external_ref: `INV-${inv.id}`,
                amount_kes: Number(inv.amount_kes || 0),
                status: inv.status
            })),
            ...bills.map((bill) => ({
                kind: 'AP_FUEL_OR_PROCUREMENT',
                external_ref: bill.lpo_number || `BILL-${bill.id}`,
                amount_kes: Number(bill.invoice_amount_kes ?? bill.total_lpo_cost ?? 0),
                discrepancy_flagged: Boolean(bill.discrepancy_flagged)
            })),
            ...vouchers.map((v) => ({
                kind: 'MILEAGE_PETTY_CASH_VOUCHER',
                external_ref: v.voucher_number,
                amount_kes: Number(v.total_amount_kes || 0),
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