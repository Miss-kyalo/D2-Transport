const test = require('node:test');
const assert = require('node:assert/strict');
const {
    getEffectiveRoles,
    stripRestrictedFinanceFields
} = require('../middleware/domainAccessMiddleware');
const {
    evaluateFuelReconciliation,
    evaluateMileageVoucher
} = require('../utils/fuelAndVoucherRules');
const {
    computeFixedMonthlyPayroll,
    validateAdvanceRequest,
    validateSalaryDispute,
    verifyStatutoryReceipt
} = require('../utils/payrollAndCutoffRules');

test('multi-role union combines primary and secondary roles from array or JSON string', () => {
    const arrayRoles = getEffectiveRoles({
        role: 'Dispatcher',
        secondary_roles: ['Accounts_Payable', 'Dispatcher']
    });
    assert.deepEqual(arrayRoles.sort(), ['Accounts_Payable', 'Dispatcher']);

    const jsonRoles = getEffectiveRoles({
        role: 'Mechanic',
        secondary_roles: '["GarageLead","Mechanic"]'
    });
    assert.deepEqual(jsonRoles.sort(), ['GarageLead', 'Mechanic']);
});

test('dispatcher and fleet manager lose revenue and fleet manager loses margin', () => {
    const base = {
        corridor_revenue: 1000000,
        monthly_sales: 1000000,
        profitability: 250000,
        profit_margin: 0.25
    };

    const forDispatcher = stripRestrictedFinanceFields({ ...base }, ['Dispatcher']);
    assert.equal(forDispatcher.corridor_revenue, undefined);
    assert.equal(forDispatcher.monthly_sales, undefined);
    assert.equal(forDispatcher.profitability, undefined);

    const forFleetManager = stripRestrictedFinanceFields({ ...base }, ['FleetManager']);
    assert.equal(forFleetManager.corridor_revenue, undefined);
    assert.equal(forFleetManager.profit_margin, undefined);
});

test('0.78 L/km benchmark flags excess fuel consumption', () => {
    const okCheck = evaluateFuelReconciliation({
        distanceKm: 100,
        lpoLiters: 78,
        actualLitersTaken: 79,
        benchmarkRate: 0.78
    });
    assert.equal(okCheck.expected_liters, 78);
    assert.equal(okCheck.discrepancy_flagged, false);

    const highCheck = evaluateFuelReconciliation({
        distanceKm: 100,
        lpoLiters: 78,
        actualLitersTaken: 95,
        benchmarkRate: 0.78
    });
    assert.equal(highCheck.discrepancy_flagged, true);
});

test('mileage voucher holds release until all 3 signatures clear and flags > 2000/day', () => {
    const heldVoucher = evaluateMileageVoucher({
        arrivalDate: '2026-01-10',
        offloadDate: '2026-01-11',
        apAdjustedDays: 2,
        dailyRateKes: 2500,
        dispatchedSignedAt: new Date(),
        receiverSignedAt: null,
        apSignedAt: null,
        isMassRelease: true
    });
    assert.equal(heldVoucher.trip_days, 2);
    assert.equal(heldVoucher.over_2000_flag, true);
    assert.equal(heldVoucher.total_amount_kes, 5000);
    assert.equal(heldVoucher.all_three_signed, false);
    assert.equal(heldVoucher.release_status, 'MassHeldPendingSignatures');

    const clearedVoucher = evaluateMileageVoucher({
        arrivalDate: '2026-01-10',
        offloadDate: '2026-01-11',
        apAdjustedDays: 2,
        dailyRateKes: 1800,
        dispatchedSignedAt: new Date(),
        receiverSignedAt: new Date(),
        apSignedAt: new Date(),
        isMassRelease: false
    });
    assert.equal(clearedVoucher.all_three_signed, true);
    assert.equal(clearedVoucher.over_2000_flag, false);
    assert.equal(clearedVoucher.total_amount_kes, 3600);
});

test('payroll fixed math, consent gate, 13th advance cutoff, and 2-day month-end dispute cutoff', () => {
    const pay = computeFixedMonthlyPayroll({
        basicPay: 45000,
        housingAllowance: 12000,
        paidOffDaysAmount: 6000,
        statutoryDeductions: 12000,
        salaryAdvanceDeduction: 15000
    });
    assert.equal(pay.gross_pay, 63000);
    assert.equal(pay.net_pay, 36000);
    assert.equal(pay.consent_statement, 'I authorize deduction of KES 15000.00.');

    const blockedAdvance = validateAdvanceRequest({
        requestDate: '2026-01-10T10:00:00Z',
        payslipSignedAt: null,
        consentSignedAt: null
    });
    assert.equal(blockedAdvance.allowed, false);

    const allowedAdvance = validateAdvanceRequest({
        requestDate: '2026-01-12T10:00:00Z',
        payslipSignedAt: new Date(),
        consentSignedAt: new Date()
    });
    assert.equal(allowedAdvance.allowed, true);

    const lateAdvance = validateAdvanceRequest({
        requestDate: '2026-01-14T10:00:00Z',
        payslipSignedAt: new Date(),
        consentSignedAt: new Date()
    });
    assert.equal(lateAdvance.allowed, false);

    const onTimeDispute = validateSalaryDispute({ disputeDate: '2026-01-31T10:00:00Z' });
    assert.equal(onTimeDispute.within_salary_dispute_window, true);

    const lateDispute = validateSalaryDispute({ disputeDate: '2026-01-30T10:00:00Z' });
    assert.equal(lateDispute.within_salary_dispute_window, false);

    const statutoryCheck = verifyStatutoryReceipt({
        statutoryType: 'NSSF',
        paymentDate: '2026-01-28',
        periodMonth: '2026-01',
        paymentNarrative: 'NSSF remittance for 2026-01',
        receiptFileUrl: '/uploads/nssf-jan-2026.pdf'
    });
    assert.equal(statutoryCheck.has_receipt, true);
    assert.equal(statutoryCheck.period_date_matches, true);
    assert.equal(statutoryCheck.narrative_matches, true);
});