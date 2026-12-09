const DEFAULT_FUEL_RATE_L_PER_KM = 0.78;
const DEFAULT_TOLERANCE_PERCENT = 5;
const DEFAULT_DAILY_RATE_KES = 1500;
const PER_DIEM_BENCHMARK_KES = 2000;

function toNum(value, fallback = null) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function parseDateOnly(rawDate) {
    if (!rawDate) return null;
    const str = String(rawDate).trim();
    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        const dt = new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));
        return Number.isNaN(dt.getTime()) ? null : dt;
    }
    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return null;
    return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
}

function calculateBillableDays(arrivalDate, offloadDate, apAdjustedDays) {
    const adjusted = toNum(apAdjustedDays, null);
    if (adjusted !== null && adjusted >= 0) {
        return Math.round(adjusted);
    }

    const start = parseDateOnly(arrivalDate);
    const end = parseDateOnly(offloadDate);
    if (!start || !end) return 0;

    const diffMs = end.getTime() - start.getTime();
    if (diffMs < 0) return 0;
    return Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)) + 1);
}

function evaluateFuelReconciliation({
    distanceKm = 0,
    lpoLiters = 0,
    actualLitersTaken = null,
    invoiceAmountKes = null,
    lpoTotalCostKes = 0,
    benchmarkRate = DEFAULT_FUEL_RATE_L_PER_KM,
    tolerancePercent = DEFAULT_TOLERANCE_PERCENT
} = {}) {
    const dist = Math.max(0, toNum(distanceKm, 0));
    const rate = toNum(benchmarkRate, null);
    const activeRate = rate !== null && rate > 0 ? rate : DEFAULT_FUEL_RATE_L_PER_KM;
    const expectedLiters = Number((dist * activeRate).toFixed(2));

    const actualLiters = toNum(actualLitersTaken, null);
    const lpoLit = Math.max(0, toNum(lpoLiters, 0));
    const lpoCost = Math.max(0, toNum(lpoTotalCostKes, 0));
    const invoiceCost = toNum(invoiceAmountKes, null);
    const tol = Math.max(0, toNum(tolerancePercent, DEFAULT_TOLERANCE_PERCENT));

    const notes = [];
    let flagged = false;

    if (actualLiters === null) {
        flagged = true;
        notes.push('Missing actual liters taken on supplier statement.');
    } else if (expectedLiters > 0) {
        const pctDiff = ((actualLiters - expectedLiters) / expectedLiters) * 100;
        if (Math.abs(pctDiff) > tol) {
            flagged = true;
            const sign = pctDiff > 0 ? '+' : '';
            notes.push(
                `Fuel burn variance (${sign}${pctDiff.toFixed(2)}%): actual ${actualLiters.toFixed(2)}L vs expected ${expectedLiters.toFixed(2)}L at ${activeRate} L/km.`
            );
        }
    } else if (actualLiters > 0 && lpoLit === 0) {
        flagged = true;
        notes.push(`Unbenchmarked fuel draw of ${actualLiters.toFixed(2)}L recorded with 0 km distance.`);
    }

    if (lpoLit > 0 && actualLiters !== null) {
        const lpoDiffPct = ((actualLiters - lpoLit) / lpoLit) * 100;
        if (Math.abs(lpoDiffPct) > tol) {
            flagged = true;
            const sign = lpoDiffPct > 0 ? '+' : '';
            notes.push(
                `Actual liters (${actualLiters.toFixed(2)}L) differ from LPO (${lpoLit.toFixed(2)}L) by ${sign}${lpoDiffPct.toFixed(2)}%.`
            );
        }
    }

    if (invoiceCost !== null && lpoCost > 0 && Math.abs(invoiceCost - lpoCost) > 0.01) {
        flagged = true;
        const diffKes = Number((invoiceCost - lpoCost).toFixed(2));
        const sign = diffKes > 0 ? '+' : '';
        notes.push(
            `Supplier invoice (KES ${invoiceCost.toFixed(2)}) differs from LPO cost (KES ${lpoCost.toFixed(2)}) by ${sign}${diffKes.toFixed(2)}.`
        );
    }

    return {
        benchmark_rate_l_per_km: activeRate,
        expected_liters: expectedLiters,
        discrepancy_flagged: flagged,
        discrepancy_notes: notes.join(' ')
    };
}

function evaluateMileageVoucher({
    arrivalDate = null,
    offloadDate = null,
    apAdjustedDays = null,
    dailyRateKes = DEFAULT_DAILY_RATE_KES,
    dispatchedSignedAt = null,
    receiverSignedAt = null,
    apSignedAt = null,
    isMassRelease = false
} = {}) {
    const billableDays = calculateBillableDays(arrivalDate, offloadDate, apAdjustedDays);
    const rate = Math.max(0, toNum(dailyRateKes, DEFAULT_DAILY_RATE_KES));
    const totalAmountKes = Number((billableDays * rate).toFixed(2));
    const over2000Flag = rate > PER_DIEM_BENCHMARK_KES;

    const allThreeSigned = Boolean(
        dispatchedSignedAt && receiverSignedAt && apSignedAt
    );

    let releaseStatus = 'Reconciled';
    if (!allThreeSigned) {
        releaseStatus = 'HeldPendingSignatures';
    } else if (over2000Flag) {
        releaseStatus = 'NeedsApproval';
    } else if (isMassRelease) {
        releaseStatus = 'MatchedPendingVerification';
    }

    return {
        billable_days: billableDays,
        daily_rate_kes: rate,
        total_amount_kes: totalAmountKes,
        over_2000_flag: over2000Flag,
        all_three_signed: allThreeSigned,
        release_status: releaseStatus
    };
}

module.exports = {
    DEFAULT_FUEL_RATE_L_PER_KM,
    DEFAULT_TOLERANCE_PERCENT,
    DEFAULT_DAILY_RATE_KES,
    PER_DIEM_BENCHMARK_KES,
    evaluateFuelReconciliation,
    evaluateMileageVoucher
};