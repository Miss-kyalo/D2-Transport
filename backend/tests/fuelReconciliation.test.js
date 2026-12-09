const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_FUEL_RATE_L_PER_KM,
    MAX_PER_DIEM_PER_DAY_KES,
    evaluateFuelReconciliation,
    calculateTripDays,
    evaluateMileageVoucher
} = require('../utils/fuelReconciliation');

test('evaluates fuel burn within tolerance and flags excess burn or invoice mismatch', () => {
    const withinTolerance = evaluateFuelReconciliation({
        distanceKm: 500,
        lpoLiters: 400,
        actualLitersTaken: 405, // 390 expected -> +3.85% (within 5%)
        invoiceAmountKes: 76000,
        lpoTotalCostKes: 76000
    });
    assert.equal(withinTolerance.benchmark_rate_l_per_km, DEFAULT_FUEL_RATE_L_PER_KM);
    assert.equal(withinTolerance.expected_liters, 390);
    assert.equal(withinTolerance.discrepancy_flagged, false);
    assert.equal(withinTolerance.discrepancy_notes, '');

    const flagged = evaluateFuelReconciliation({
        distanceKm: 500,
        actualLitersTaken: 450, // +15.38%
        invoiceAmountKes: 82000.5,
        lpoTotalCostKes: 80000
    });
    assert.equal(flagged.discrepancy_flagged, true);
    assert.match(flagged.discrepancy_notes, /Fuel burn variance/);
    assert.match(flagged.discrepancy_notes, /Supplier invoice/);
});

test('calculates inclusive trip days and handles invalid dates safely', () => {
    assert.equal(calculateTripDays('2026-01-10', '2026-01-10'), 1);
    assert.equal(calculateTripDays('2026-01-10', '2026-01-12'), 3);
    assert.equal(calculateTripDays('2026-01-15', '2026-01-10'), 1);
    assert.equal(calculateTripDays(null, '2026-01-12'), 1);
});

test('evaluates mileage voucher per-diem cap and signature hold states', () => {
    const held = evaluateMileageVoucher({
        arrivalDate: '2026-02-01',
        offloadDate: '2026-02-03',
        dailyRateKes: 2500,
        dispatchedSignedAt: '2026-02-03T10:00:00Z',
        receiverSignedAt: null,
        apSignedAt: null,
        isMassRelease: false
    });
    assert.equal(held.trip_days, 3);
    assert.equal(held.effective_days, 3);
    assert.equal(held.max_statutory_per_diem_kes, MAX_PER_DIEM_PER_DAY_KES);
    assert.equal(held.over_2000_flag, true);
    assert.equal(held.total_amount_kes, 7500);
    assert.equal(held.all_three_signed, false);
    assert.equal(held.release_status, 'HeldPendingSignatures');

    const massHeld = evaluateMileageVoucher({
        arrivalDate: '2026-02-01',
        offloadDate: '2026-02-03',
        apAdjustedDays: 2,
        dailyRateKes: 1800,
        dispatchedSignedAt: '2026-02-03T10:00:00Z',
        receiverSignedAt: '2026-02-03T11:00:00Z',
        apSignedAt: null,
        isMassRelease: true
    });
    assert.equal(massHeld.effective_days, 2);
    assert.equal(massHeld.over_2000_flag, false);
    assert.equal(massHeld.total_amount_kes, 3600);
    assert.equal(massHeld.release_status, 'MassHeldPendingSignatures');

    const released = evaluateMileageVoucher({
        arrivalDate: '2026-02-01',
        offloadDate: '2026-02-02',
        dailyRateKes: 1500,
        dispatchedSignedAt: '2026-02-02T10:00:00Z',
        receiverSignedAt: '2026-02-02T11:00:00Z',
        apSignedAt: '2026-02-02T12:00:00Z'
    });
    assert.equal(released.all_three_signed, true);
    assert.equal(released.release_status, 'Released');
});