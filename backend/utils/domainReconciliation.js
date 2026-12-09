const { evaluateFuelReconciliation, evaluateMileageVoucher } = require('./fuelReconciliation');

function toNum(v, fallback = null) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRow(domain, item, index) {
  const rowKey = String(item.row_key ?? item.id ?? item.row ?? index + 1);

  if (domain === 'fuel') {
    const evalRes = evaluateFuelReconciliation({
      distanceKm: item.distance_km,
      lpoLiters: item.lpo_liters,
      actualLitersTaken: item.actual_liters_taken,
      invoiceAmountKes: item.invoice_amount_kes,
      lpoTotalCostKes: item.lpo_total_cost_kes,
      benchmarkRate: item.benchmark_rate_l_per_km
    });
    const flagged = Boolean(evalRes.discrepancy_flagged);
    return {
      row_key: rowKey,
      domain,
      raw: item,
      discrepancy_flagged: flagged,
      discrepancy_notes: evalRes.discrepancy_notes,
      reconciliation_status: flagged ? 'FlaggedForReview' : 'Reconciled',
      needs_ai: flagged || !item.lpo_number || evalRes.actual_liters_taken === null
    };
  }

  if (domain === 'petty_cash') {
    const voucherEval = evaluateMileageVoucher({
      arrivalDate: item.arrival_date,
      offloadDate: item.offload_date,
      apAdjustedDays: item.ap_adjusted_days,
      dailyRateKes: item.daily_rate_kes,
      dispatchedSignedAt: item.dispatched_signed_at,
      receiverSignedAt: item.receiver_signed_at,
      apSignedAt: item.ap_signed_at,
      isMassRelease: Boolean(item.is_mass_release)
    });
    const claimed = toNum(item.claimed_amount_kes ?? item.amount_kes ?? voucherEval.total_amount_kes, 0);
    const receipted = toNum(item.receipted_amount_kes ?? item.spent_amount_kes, null);
    const notes = [];

    if (!voucherEval.all_three_signed) {
      notes.push(`Pending required signatures (${voucherEval.release_status}).`);
    }
    if (voucherEval.over_2000_flag) {
      notes.push(`Daily rate KES ${voucherEval.daily_rate_kes} exceeds KES 2000 statutory per-diem benchmark.`);
    }
    if (receipted !== null && Math.abs(claimed - receipted) > 0.01) {
      notes.push(`Claimed/disbursed KES ${claimed.toFixed(2)} differs from receipted KES ${receipted.toFixed(2)}.`);
    }

    const flagged = notes.length > 0;
    return {
      row_key: rowKey,
      domain,
      raw: item,
      discrepancy_flagged: flagged,
      discrepancy_notes: notes.join(' '),
      reconciliation_status: !voucherEval.all_three_signed
        ? voucherEval.release_status
        : flagged
          ? 'FlaggedForReview'
          : 'Reconciled',
      needs_ai: flagged || receipted === null
    };
  }

  if (domain === 'inventory') {
    const systemQty = toNum(item.qty_available ?? item.qty_on_hand ?? item.system_qty, 0);
    const countedQty = toNum(item.counted_qty ?? item.physical_qty ?? item.actual_qty, null);
    const notes = [];

    if (systemQty < 0) {
      notes.push(`Negative stock quantity (${systemQty}) detected.`);
    }
    if (countedQty !== null && Math.abs(countedQty - systemQty) > 0.001) {
      const diff = Number((countedQty - systemQty).toFixed(2));
      notes.push(`Physical count (${countedQty}) vs system stock (${systemQty}) variance (${diff > 0 ? '+' : ''}${diff}).`);
    }

    const flagged = notes.length > 0;
    return {
      row_key: rowKey,
      domain,
      raw: item,
      discrepancy_flagged: flagged,
      discrepancy_notes: notes.join(' '),
      reconciliation_status: flagged ? 'FlaggedForReview' : 'Reconciled',
      needs_ai: flagged || countedQty === null
    };
  }

  if (domain === 'payroll_statutory') {
    const deducted = toNum(item.statutory_deductions ?? item.deducted_statutory_kes, 0);
    const statutoryPaid = toNum(
      item.statutory_paid_kes ?? item.statutory_remitted_kes ?? item.paid_statutory_kes,
      null
    );
    const notes = [];

    if (statutoryPaid === null) {
      notes.push('Missing statutory paid amount for the period.');
    } else if (Math.abs(deducted - statutoryPaid) > 0.01) {
      const diff = Number((statutoryPaid - deducted).toFixed(2));
      notes.push(
        `Statutory paid that month (KES ${statutoryPaid.toFixed(2)}) does not match payroll statutory deductions (KES ${deducted.toFixed(2)}; diff ${diff > 0 ? '+' : ''}${diff}).`
      );
    }
    if (item.payslip_signed === false || item.consent_signed === false) {
      notes.push('Missing signed payslip or employee consent.');
    }

    const flagged = notes.length > 0;
    return {
      row_key: rowKey,
      domain,
      raw: item,
      discrepancy_flagged: flagged,
      discrepancy_notes: notes.join(' '),
      reconciliation_status: flagged ? 'FlaggedForReview' : 'Reconciled',
      needs_ai: flagged
    };
  }

  // Fallback for ar_quickbooks, containers_garage, or other blueprint items
  const expectedAmt = toNum(item.expected_amount_kes ?? item.lpo_total_cost_kes ?? item.amount_kes, null);
  const actualAmt = toNum(item.actual_amount_kes ?? item.invoice_amount_kes ?? item.total_amount_kes, null);
  const notes = [];

  if (expectedAmt !== null && actualAmt !== null && Math.abs(expectedAmt - actualAmt) > 0.01) {
    notes.push(`Amount mismatch: expected KES ${expectedAmt.toFixed(2)} vs actual KES ${actualAmt.toFixed(2)}.`);
  }
  if (item.discrepancy_flagged) {
    notes.push(String(item.discrepancy_notes || 'Upstream discrepancy flagged.'));
  }

  const flagged = notes.length > 0;
  return {
    row_key: rowKey,
    domain,
    raw: item,
    discrepancy_flagged: flagged,
    discrepancy_notes: notes.join(' '),
    reconciliation_status: flagged ? 'FlaggedForReview' : 'Reconciled',
    needs_ai: flagged || expectedAmt === null || actualAmt === null
  };
}

async function reconcileDomainRecords(domain, records = [], { aiAssistFn = null } = {}) {
  const safeList = Array.isArray(records) ? records : [];
  const rows = safeList.map((item, idx) => {
    const base = normalizeRow(domain, item, idx);
    return {
      row_key: base.row_key,
      domain: base.domain,
      ...base.raw,
      discrepancy_flagged: base.discrepancy_flagged,
      discrepancy_notes: base.discrepancy_notes,
      reconciliation_status: base.reconciliation_status,
      ai_assisted: false,
      ai_confidence: null,
      ai_suggestion: null,
      _needs_ai: base.needs_ai
    };
  });

  if (typeof aiAssistFn === 'function') {
    const candidates = rows.filter((r) => r._needs_ai);
    if (candidates.length > 0) {
      const suggestions = await aiAssistFn(domain, candidates);
      const byKey = new Map(
        (Array.isArray(suggestions) ? suggestions : []).map((s) => [String(s.row_key), s])
      );

      for (const r of rows) {
        const sug = byKey.get(r.row_key);
        if (!sug) continue;
        r.ai_assisted = true;
        r.ai_confidence = toNum(sug.confidence, null);
        r.ai_suggestion = String(sug.summary || sug.notes || '').slice(0, 300);

        if (!r.discrepancy_flagged && sug.suggested_status) {
          r.reconciliation_status = String(sug.suggested_status);
        }
        if (sug.notes) {
          const cleanNote = String(sug.notes).slice(0, 300);
          r.discrepancy_notes = r.discrepancy_notes
            ? `${r.discrepancy_notes} | AI: ${cleanNote}`
            : `AI: ${cleanNote}`;
        }
      }
    }
  }

  const cleanedRows = rows.map(({ _needs_ai, ...rest }) => rest);
  return {
    domain,
    rows: cleanedRows,
    flagged_count: cleanedRows.filter((r) => r.discrepancy_flagged).length,
    requires_human_confirmation: true
  };
}

module.exports = {
  reconcileDomainRecords
};