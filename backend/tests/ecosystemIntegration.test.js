const test = require('node:test');
const assert = require('node:assert/strict');
const {
    enforceReadOnlyAuditor,
    enforceGarageIsolatedLogin
} = require('../middleware/domainAccessMiddleware');
const {
    calculateTripDays,
    evaluateMileageVoucher
} = require('../utils/fuelAndVoucherRules');
const {
    validateAdvanceRequest,
    validateSalaryDispute
} = require('../utils/payrollAndCutoffRules');

function makeMockRes() {
    const res = {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
    return res;
}

test('Read_Only_Auditor can read but is blocked from write methods', () => {
    const readReq = { method: 'GET', isAuditor: true };
    const readRes = makeMockRes();
    let readNextCalled = false;
    enforceReadOnlyAuditor(readReq, readRes, () => {
        readNextCalled = true;
    });
    assert.equal(readNextCalled, true);

    const writeReq = { method: 'POST', isAuditor: true };
    const writeRes = makeMockRes();
    let writeNextCalled = false;
    enforceReadOnlyAuditor(writeReq, writeRes, () => {
        writeNextCalled = true;
    });
    assert.equal(writeNextCalled, false);
    assert.equal(writeRes.statusCode, 403);
});

test('Garage-only login can access garage routes but is blocked from non-garage routes', () => {
    const allowedReq = {
        originalUrl: '/api/garage/inspections',
        user: { garage_only_login: true }
    };
    const allowedRes = makeMockRes();
    let allowedNextCalled = false;
    enforceGarageIsolatedLogin(allowedReq, allowedRes, () => {
        allowedNextCalled = true;
    });
    assert.equal(allowedNextCalled, true);

    const blockedReq = {
        originalUrl: '/api/finance/ar/overview',
        user: { garage_only_login: true }
    };
    const blockedRes = makeMockRes();
    let blockedNextCalled = false;
    enforceGarageIsolatedLogin(blockedReq, blockedRes, () => {
        blockedNextCalled = true;
    });
    assert.equal(blockedNextCalled, false);
    assert.equal(blockedRes.statusCode, 403);
});

test('Arrival on Day 1 and offload on Day 2 equals 2 trip days and holds release until all 3 sign', () => {
    const days = calculateTripDays('2026-01-14', '2026-01-15');
    assert.equal(days, 2);

    const voucher = evaluateMileageVoucher({
        arrivalDate: '2026-01-14',
        offloadDate: '2026-01-15',
        dailyRateKes: 2000,
        dispatchedSignedAt: new Date(),
        receiverSignedAt: new Date(),
        apSignedAt: null,
        isMassRelease: false
    });

    assert.equal(voucher.trip_days, 2);
    assert.equal(voucher.total_amount_kes, 4000);
    assert.equal(voucher.all_three_signed, false);
    assert.equal(voucher.release_status, 'HeldPendingSignatures');
});

test('Advance allowed on or before 13th when both payslip and consent are signed', () => {
    const ok = validateAdvanceRequest({
        requestDate: '2026-01-13T12:00:00Z',
        payslipSignedAt: new Date('2026-01-05T08:00:00Z'),
        consentSignedAt: new Date('2026-01-05T08:05:00Z')
    });
    assert.equal(ok.allowed, true);

    const disputeOk = validateSalaryDispute({ disputeDate: '2026-01-28T10:00:00Z' });
    assert.equal(disputeOk.within_salary_dispute_window, true);
});