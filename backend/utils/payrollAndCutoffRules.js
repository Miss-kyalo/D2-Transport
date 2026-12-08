function parseDateSafe(input) {
    if (!input) return new Date();
    if (input instanceof Date) return input;
    const str = String(input).trim();
    const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (dateOnlyMatch) {
        return new Date(Date.UTC(
            Number(dateOnlyMatch[1]),
            Number(dateOnlyMatch[2]) - 1,
            Number(dateOnlyMatch[3])
        ));
    }
    const parsed = new Date(str);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function computeFixedMonthlyPayroll({
    basicPay = 0,
    housingAllowance = 0,
    paidOffDaysAmount = 0,
    statutoryDeductions = 0,
    salaryAdvanceDeduction = 0
}) {
    const basic = Number(basicPay || 0);
    const housing = Number(housingAllowance || 0);
    const offPay = Number(paidOffDaysAmount || 0);
    const grossPay = Number((basic + housing + offPay).toFixed(2));
    const statutory = Number(statutoryDeductions || 0);
    const advance = Number(salaryAdvanceDeduction || 0);
    const netPay = Number((grossPay - statutory - advance).toFixed(2));

    return {
        basic_pay: basic,
        housing_allowance: housing,
        paid_off_days_amount: offPay,
        gross_pay: grossPay,
        statutory_deductions: statutory,
        salary_advance_deduction: advance,
        net_pay: netPay,
        consent_statement: `I authorize deduction of KES ${advance.toFixed(2)}.`
    };
}

function validateAdvanceRequest({ requestDate, payslipSignedAt, consentSignedAt }) {
    const dt = parseDateSafe(requestDate);
    const dayOfMonth = dt.getUTCDate();

    if (dayOfMonth > 13) {
        return {
            allowed: false,
            reason: 'Salary advance requests close on the 13th of each month.'
        };
    }

    if (!payslipSignedAt || !consentSignedAt) {
        return {
            allowed: false,
            reason: 'Advance requests are blocked until both the monthly payslip and consent form are signed.'
        };
    }

    return { allowed: true, reason: null };
}

function validateSalaryDispute({ disputeDate }) {
    const dt = parseDateSafe(disputeDate);
    const year = dt.getUTCFullYear();
    const month = dt.getUTCMonth();
    const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const cutoffDay = lastDayOfMonth - 2;

    if (dt.getUTCDate() > cutoffDay) {
        return {
            within_salary_dispute_window: false,
            dispute_policy_note: 'Salary disputes close 2 days before month-end. Any other dispute is resolved with the advance—no payments in between.'
        };
    }

    return {
        within_salary_dispute_window: true,
        dispute_policy_note: 'Any other dispute is resolved with the advance—no payments in between.'
    };
}

function verifyStatutoryReceipt({ statutoryType, paymentDate, periodMonth, paymentNarrative, receiptFileUrl }) {
    const expectedPeriodPrefix = String(periodMonth || '').trim();
    const dt = parseDateSafe(paymentDate);
    const dateStr = dt.toISOString().slice(0, 7);
    const periodDateMatches = Boolean(expectedPeriodPrefix && dateStr === expectedPeriodPrefix);

    const normalizedNarrative = String(paymentNarrative || '').toLowerCase();
    const normalizedType = String(statutoryType || '').toLowerCase();
    const narrativeMatches = Boolean(
        normalizedType &&
        normalizedNarrative.includes(normalizedType) &&
        (!expectedPeriodPrefix || normalizedNarrative.includes(expectedPeriodPrefix.toLowerCase()))
    );

    return {
        has_receipt: Boolean(receiptFileUrl && String(receiptFileUrl).trim().length > 0),
        period_date_matches: periodDateMatches,
        narrative_matches: narrativeMatches
    };
}

module.exports = {
    parseDateSafe,
    computeFixedMonthlyPayroll,
    validateAdvanceRequest,
    validateSalaryDispute,
    verifyStatutoryReceipt
};