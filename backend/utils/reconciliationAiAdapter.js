const { GoogleGenAI, Type } = require('@google/genai');

const SUPPORTED_DOMAINS = new Set([
  'fuel',
  'petty_cash',
  'inventory',
  'payroll_statutory',
  'ar_quickbooks',
  'containers_garage'
]);

const RECONCILE_SUGGESTIONS_SCHEMA = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      row_key: { type: Type.STRING },
      confidence: { type: Type.NUMBER },
      suggested_status: {
        type: Type.STRING,
        enum: [
          'Reconciled',
          'FlaggedForReview',
          'MatchedPendingVerification',
          'NeedsApproval',
          'HeldPendingSignatures'
        ]
      },
      summary: { type: Type.STRING },
      notes: { type: Type.STRING }
    },
    required: ['row_key', 'confidence', 'suggested_status', 'notes']
  }
};

function buildDomainPrompt(domain, rows) {
  const domainInstructions = {
    fuel:
      'Review fuel statement/LPO rows for burn variance vs. expected liters, missing LPOs, or invoice vs. LPO cost mismatches.',
    petty_cash:
      'Review petty cash and mileage voucher rows for unverified receipts, over-limit per diem (e.g. > 2000 KES/day), missing signatures, or float variance.',
    inventory:
      'Review inventory rows for stock count vs. system qty_on_hand/qty_available variance, negative/reserved stock anomalies, or unposted part movements.',
    payroll_statutory:
      'Review payroll rows reconciled against statutory amounts paid that month (PAYE, NSSF, SHIF/Housing Levy, or total statutory_paid_kes vs. statutory_deductions) and flag short/over remittances or missing signed payslips/consents.',
    ar_quickbooks:
      'Review AR invoices, AP bills, and vouchers queued for QuickBooks sync for reference mismatches, amount differences, or flagged items requiring AP sign-off.',
    containers_garage:
      'Review container gate movements (ISO 6346 / CODECO) or heavy-duty garage job cards/parts usage for missing EIR/seal/truck references, damage flags, or unbilled parts.'
  };

  return [
    `You are an enterprise accounting, audit, and fleet operations reconciliation assistant for domain "${domain}".`,
    domainInstructions[domain] || 'Review flagged or incomplete records for reconciliation discrepancies.',
    'Write concise, factual audit notes for human finance/operations review.',
    'Never mark a hard deterministic discrepancy as cleared without human verification.',
    `Candidate rows JSON: ${JSON.stringify(rows.slice(0, 60))}`
  ].join(' ');
}

function createReconciliationAiAssistFn() {
  if (!process.env.GEMINI_API_KEY) {
    return null;
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  return async function reconciliationAiAssistFn(domain, candidateRows = []) {
    if (!SUPPORTED_DOMAINS.has(domain)) {
      throw new Error(`Unsupported reconciliation domain: ${String(domain)}`);
    }
    if (!Array.isArray(candidateRows) || candidateRows.length === 0) {
      return [];
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: buildDomainPrompt(domain, candidateRows),
      config: {
        responseMimeType: 'application/json',
        responseSchema: RECONCILE_SUGGESTIONS_SCHEMA,
        temperature: 0.1
      }
    });

    try {
      const parsed = JSON.parse(response.text || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
}

module.exports = {
  SUPPORTED_DOMAINS,
  createReconciliationAiAssistFn
};