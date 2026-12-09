const test = require('node:test');
const assert = require('node:assert/strict');
const {
    exportFuelStatementsToExcelBuffer,
    parseFuelStatementExcelBuffer,
    exportReconciledFuelStatementsToExcelBuffer,
    parseReconciledFuelStatementExcelBuffer,
    aiReconcileFuelStatements
} = require('../utils/fuelStatementWorkbook');

test('round-trips fuel statements and flags variance on import', async () => {
    const buffer = await exportFuelStatementsToExcelBuffer([
        {
            statement_ref: 'FST-001',
            fuel_date: '2026-03-01',
            truck_plate: 'kaa 123a',
            driver_name: '=SUM(1,1)',
            lpo_number: 'LPO-10',
            distance_km: 500,
            lpo_liters: 400,
            actual_liters_taken: 450,
            lpo_total_cost_kes: 80000,
            invoice_amount_kes: 80000
        }
    ]);

    const parsed = await parseFuelStatementExcelBuffer(buffer);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].truck_plate, 'KAA 123A');
    assert.equal(parsed.rows[0].driver_name, "'=SUM(1,1)");
    assert.equal(parsed.rows[0].expected_liters, 390);
    assert.equal(parsed.rows[0].discrepancy_flagged, true);
});

test('exports and imports reconciled fuel statements with status and notes', async () => {
    const buffer = await exportReconciledFuelStatementsToExcelBuffer([
        {
            statement_ref: 'FST-002',
            fuel_date: '2026-03-02',
            truck_plate: 'KBB 456B',
            driver_name: 'Driver Two',
            lpo_number: 'LPO-11',
            distance_km: 500,
            lpo_liters: 390,
            actual_liters_taken: 392,
            lpo_total_cost_kes: 76050,
            invoice_amount_kes: 76050
        }
    ]);

    const parsed = await parseReconciledFuelStatementExcelBuffer(buffer);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].discrepancy_flagged, false);
    assert.equal(parsed.rows[0].reconciliation_status, 'Reconciled');
});

test('aiReconcileFuelStatements runs deterministically when no AI hook is provided', async () => {
    const result = await aiReconcileFuelStatements([
        {
            row: 2,
            statement_ref: 'FST-101',
            fuel_date: '2026-03-05',
            truck_plate: 'kcc 789c',
            driver_name: 'Driver A',
            lpo_number: 'LPO-20',
            distance_km: 400,
            lpo_liters: 312,
            actual_liters_taken: 315, // 312 expected -> +0.96%
            lpo_total_cost_kes: 60000,
            invoice_amount_kes: 60000
        },
        {
            row: 3,
            statement_ref: 'FST-102',
            fuel_date: '2026-03-06',
            truck_plate: 'kdd 012d',
            driver_name: 'Driver B',
            lpo_number: '',
            distance_km: 500,
            lpo_liters: 390,
            actual_liters_taken: 460, // +17.95%
            lpo_total_cost_kes: 75000,
            invoice_amount_kes: 78000
        }
    ]);

    assert.equal(result.requires_human_confirmation, true);
    assert.equal(result.rows.length, 2);

    assert.equal(result.rows[0].discrepancy_flagged, false);
    assert.equal(result.rows[0].reconciliation_status, 'Reconciled');
    assert.equal(result.rows[0].ai_assisted, false);

    assert.equal(result.rows[1].discrepancy_flagged, true);
    assert.equal(result.rows[1].reconciliation_status, 'FlaggedForReview');
    assert.equal(result.rows[1].ai_assisted, false);
});

test('aiReconcileFuelStatements passes only candidate rows to aiAssistFn and preserves discrepancy flags', async () => {
    let receivedCandidates = [];

    const result = await aiReconcileFuelStatements(
        [
            {
                row: 2,
                statement_ref: 'FST-201',
                fuel_date: '2026-03-10',
                truck_plate: 'KCC 789C',
                driver_name: 'Clean Driver',
                lpo_number: 'LPO-30',
                distance_km: 500,
                lpo_liters: 390,
                actual_liters_taken: 390,
                lpo_total_cost_kes: 76000,
                invoice_amount_kes: 76000
            },
            {
                row: 3,
                statement_ref: 'FST-202',
                fuel_date: '2026-03-11',
                truck_plate: 'KDD 012D',
                driver_name: 'Missing LPO Driver',
                lpo_number: '',
                distance_km: 500,
                lpo_liters: 390,
                actual_liters_taken: 392,
                lpo_total_cost_kes: 76000,
                invoice_amount_kes: 76000
            },
            {
                row: 4,
                statement_ref: 'FST-203',
                fuel_date: '2026-03-12',
                truck_plate: 'KEE 345E',
                driver_name: 'Overburn Driver',
                lpo_number: 'LPO-32',
                distance_km: 500,
                lpo_liters: 390,
                actual_liters_taken: 470, // +20.51%
                lpo_total_cost_kes: 76000,
                invoice_amount_kes: 76000
            }
        ],
        {
            aiAssistFn: async (candidates) => {
                receivedCandidates = candidates;
                return [
                    {
                        row: 3,
                        confidence: 0.92,
                        suggested_status: 'MatchedPendingVerification',
                        notes: 'Likely matches LPO-31 issued same day for KDD 012D.'
                    },
                    {
                        row: 4,
                        confidence: 0.88,
                        suggested_status: 'Reconciled', // Must not clear discrepancy_flagged: true
                        notes: 'Possible heavy gradient/idling.'
                    }
                ];
            }
        }
    );

    assert.deepEqual(receivedCandidates.map((c) => c.row), [3, 4]);

    // Row 2 was clean and not sent to AI
    assert.equal(result.rows[0].ai_assisted, false);
    assert.equal(result.rows[0].reconciliation_status, 'Reconciled');

    // Row 3 received AI suggestion and updated status
    assert.equal(result.rows[1].ai_assisted, true);
    assert.equal(result.rows[1].ai_confidence, 0.92);
    assert.equal(result.rows[1].reconciliation_status, 'MatchedPendingVerification');
    assert.match(result.rows[1].discrepancy_notes, /AI: Likely matches LPO-31/);

    // Row 4 keeps discrepancy_flagged: true and FlaggedForReview despite AI suggesting Reconciled
    assert.equal(result.rows[2].ai_assisted, true);
    assert.equal(result.rows[2].discrepancy_flagged, true);
    assert.equal(result.rows[2].reconciliation_status, 'FlaggedForReview');
    assert.match(result.rows[2].discrepancy_notes, /Fuel burn variance/);
    assert.match(result.rows[2].discrepancy_notes, /AI: Possible heavy gradient\/idling\./);
});