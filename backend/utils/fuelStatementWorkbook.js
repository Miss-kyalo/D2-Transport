async function aiReconcileFuelStatements(
    records = [],
    {
        tolerancePercent = 5,
        aiAssistFn = null
    } = {}
) {
    const safeRecords = Array.isArray(records) ? records : [];

    // Step 1: Deterministic baseline evaluation for every row
    const baselineRows = safeRecords.map((rec, index) => {
        const rate = toOptionalNumber(rec.benchmark_rate_l_per_km);
        const distanceKm = toOptionalNumber(rec.distance_km) ?? 0;
        const actualLiters = toOptionalNumber(rec.actual_liters_taken);
        const lpoLiters = toOptionalNumber(rec.lpo_liters) ?? 0;
        const lpoCost = toOptionalNumber(rec.lpo_total_cost_kes) ?? 0;
        const invoiceCost = toOptionalNumber(rec.invoice_amount_kes);

        const evalResult = evaluateFuelReconciliation({
            distanceKm,
            lpoLiters,
            actualLitersTaken: actualLiters,
            invoiceAmountKes: invoiceCost,
            lpoTotalCostKes: lpoCost,
            benchmarkRate: Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_FUEL_RATE_L_PER_KM,
            tolerancePercent
        });

        const varianceLiters = actualLiters !== null && Number.isFinite(actualLiters)
            ? Number((actualLiters - evalResult.expected_liters).toFixed(2))
            : null;
        const variancePercent = varianceLiters !== null && evalResult.expected_liters > 0
            ? Number(((varianceLiters / evalResult.expected_liters) * 100).toFixed(2))
            : null;

        return {
            row: rec.row ?? index + 2,
            statement_ref: sanitizeTextCell(rec.statement_ref ?? rec.id ?? '', 60),
            fuel_date: sanitizeTextCell(rec.fuel_date ?? '', 30),
            truck_plate: sanitizeTextCell(rec.truck_plate ?? rec.plate_number ?? '', 30).toUpperCase(),
            driver_name: sanitizeTextCell(rec.driver_name ?? '', 100),
            lpo_number: sanitizeTextCell(rec.lpo_number ?? '', 60),
            distance_km: distanceKm,
            lpo_liters: lpoLiters,
            actual_liters_taken: actualLiters,
            lpo_total_cost_kes: lpoCost,
            invoice_amount_kes: invoiceCost,
            ...evalResult,
            variance_liters: varianceLiters,
            variance_percent: variancePercent,
            reconciliation_status: evalResult.discrepancy_flagged ? 'FlaggedForReview' : 'Reconciled',
            ai_assisted: false,
            ai_confidence: null,
            ai_suggestion: null
        };
    });

    // Step 2: Optional AI pass for flagged or unmatched rows (with safe fallback)
    if (typeof aiAssistFn === 'function') {
        const candidates = baselineRows.filter(
            (r) => r.discrepancy_flagged || !r.lpo_number || r.actual_liters_taken === null
        );
        if (candidates.length > 0) {
            const suggestions = await aiAssistFn(candidates);
            const byRow = new Map(
                (Array.isArray(suggestions) ? suggestions : []).map((item) => [item.row, item])
            );

            for (const rowItem of baselineRows) {
                const suggestion = byRow.get(rowItem.row);
                if (!suggestion) continue;

                rowItem.ai_assisted = true;
                rowItem.ai_confidence = toOptionalNumber(suggestion.confidence);
                rowItem.ai_suggestion = sanitizeTextCell(suggestion.summary || suggestion.notes || '', 300);

                // Never clear a hard deterministic discrepancy automatically unless explicitly reviewed
                if (!rowItem.discrepancy_flagged && suggestion.suggested_status) {
                    rowItem.reconciliation_status = sanitizeTextCell(suggestion.suggested_status, 40) || rowItem.reconciliation_status;
                }
                if (suggestion.notes) {
                    const cleanNote = sanitizeTextCell(suggestion.notes, 300);
                    rowItem.discrepancy_notes = rowItem.discrepancy_notes
                        ? `${rowItem.discrepancy_notes} | AI: ${cleanNote}`
                        : `AI: ${cleanNote}`;
                }
            }
        }
    }

    return {
        rows: baselineRows,
        requires_human_confirmation: true
    };
}