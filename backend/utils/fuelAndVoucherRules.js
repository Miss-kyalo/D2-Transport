const DEFAULT_FUEL_RATE_L_PER_KM = 0.78;
const MAX_PER_DIEM_PER_DAY_KES = 2000;

function evaluateFuelReconciliation({
    distanceKm,
    lpoLiters,
    actualLitersTaken,
    invoiceAmountKes,
    lpoTotalCostKes,
    benchmarkRate = DEFAULT_FUEL_RATE_L_PER_KM,
    tolerancePercent = 5
}) {
    const dist = Number(distanceKm || 0);
    const actualLit = actualLitersTaken !== null && actualLitersTaken !== undefined
        ? Number(actualLitersTaken)
        : null;
    const expectedLiters = Number((dist * Number(benchmarkRate || DEFAULT_FUEL_RATE_L_PER_KM)).toFixed(2));

    const flags = [];
    if (actualLit !== null && expectedLiters > 0) {
        const diffLiters = Number((actualLit - expectedLiters).toFixed(2));
        const diffPct = Number(((Math.abs(diffLiters) / expectedLiters) * 100).toFixed(2));
        if (diffPct > tolerancePercent) {
            flags.push(`Fuel burn variance (${diffLiters > 0 ? '+' : ''}${diffLiters} L / ${diffPct}%) exceeds ${tolerancePercent}% tolerance on ${benchmarkRate} L/km benchmark.`);
        }
    }

    if (
        invoiceAmountKes !== null &&
        invoiceAmountKes !== undefined &&
        lpoTotalCostKes !== null &&
        lpoTotalCostKes !== undefined &&
        Math.abs(Number(invoiceAmountKes) - Number(lpoTotalCostKes)) > 0.01
    ) {
        flags.push(`Supplier invoice (KES ${Number(invoiceAmountKes).toFixed(2)}) does not match LPO total (KES ${Number(lpoTotalCostKes).toFixed(2)}).`);
    }

    return {
        benchmark_rate_l_per_km: Number(benchmarkRate || DEFAULT_FUEL_RATE_L_PER_KM),
        expected_liters: expectedLiters,
        actual_liters_taken: actualLit,
        discrepancy_flagged: flags.length > 0,
        discrepancy_notes: flags.join(' ')
    };
}

function calculateTripDays(arrivalDate, offloadDate) {
    const start = new Date(arrivalDate);
    const end = new Date(offloadDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
        return 1;
    }
    const utcStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
    const utcEnd = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
    const diffDays = Math.floor((utcEnd - utcStart) / (1000 * 60 * 60 * 24)) + 1;
    return Math.max(1, diffDays);
}

function evaluateMileageVoucher({
    arrivalDate,
    offloadDate,
    apAdjustedDays,
    dailyRateKes,
    dispatchedSignedAt,
    receiverSignedAt,
    apSignedAt,
    isMassRelease = false
}) {
    const tripDays = calculateTripDays(arrivalDate, offloadDate);
    const effectiveDays = apAdjustedDays !== null && apAdjustedDays !== undefined
        ? Math.max(1, Number(apAdjustedDays))
        : tripDays;
    const rate = Number(dailyRateKes || 0);
    const over2000Flag = rate > MAX_PER_DIEM_PER_DAY_KES;
    const totalAmountKes = Number((effectiveDays * rate).toFixed(2));

    const allThreeSigned = Boolean(dispatchedSignedAt && receiverSignedAt && apSignedAt);
    let releaseStatus = 'Released';
    if (!allThreeSigned && isMassRelease) {
        releaseStatus = 'MassHeldPendingSignatures';
    } else if (!allThreeSigned) {
        releaseStatus = 'HeldPendingSignatures';
    }

    return {
        notice: 'Must sign before another mileage release. If mileage is mass-released, release is held until all signatures are cleared.',
        trip_days: tripDays,
        effective_days: effectiveDays,
        daily_rate_kes: rate,
        max_statutory_per_diem_kes: MAX_PER_DIEM_PER_DAY_KES,
        over_2000_flag: over2000Flag,
        total_amount_kes: totalAmountKes,
        all_three_signed: allThreeSigned,
        release_status: releaseStatus
    };
}

module.exports = {
    DEFAULT_FUEL_RATE_L_PER_KM,
    MAX_PER_DIEM_PER_DAY_KES,
    evaluateFuelReconciliation,
    calculateTripDays,
    evaluateMileageVoucher
};