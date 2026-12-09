const test = require('node:test');
const assert = require('node:assert/strict');
const { validateIso6346, evaluateReleaseEligibility } = require('./depotCompliance');

test('validates ISO 6346 check digits, check-digit 0 rollover, and normalizes input', () => {
    assert.equal(validateIso6346(' csqu3054383 ').valid, true);
    assert.equal(validateIso6346(' csqu3054383 ').normalized, 'CSQU3054383');
    assert.equal(validateIso6346('CSQU3054384').valid, false);
    assert.equal(validateIso6346('invalid').valid, false);
    assert.equal(validateIso6346(null).valid, false);
    assert.equal(validateIso6346({}).valid, false);

    // MSCU1234565 -> sum mod 11 === 10 -> expectedCheckDigit === 0
    const rollover = validateIso6346('mscu1234560');
    assert.equal(rollover.expectedCheckDigit, 0);
    assert.equal(rollover.valid, true);
});

test('reports exact release blockers until customs and cleaning are cleared', () => {
    const container = {
        customs_hold: true,
        kebs_hold: false,
        condition_status: 'Sound',
        cleaning_status: 'Pending',
        kephis_cleared: false
    };
    assert.deepEqual(evaluateReleaseEligibility(container), {
        allowed: false,
        blockers: ['Active KRA Customs hold on container.', 'Container has not completed sweeping/cleaning.']
    });
    assert.deepEqual(
        evaluateReleaseEligibility({ ...container, customs_hold: false, cleaning_status: 'Swept_Clean' }),
        { allowed: true, blockers: [] }
    );
    assert.equal(
        evaluateReleaseEligibility({ ...container, customs_hold: false, cleaning_status: 'unknown' }).allowed,
        false
    );
});

test('blocks release on KEBS hold or Damaged condition even when swept clean', () => {
    const base = {
        customs_hold: false,
        kebs_hold: false,
        condition_status: 'Sound',
        cleaning_status: 'Swept_Clean',
        kephis_cleared: false
    };

    assert.deepEqual(evaluateReleaseEligibility({ ...base, kebs_hold: true }), {
        allowed: false,
        blockers: ['Active KEBS conformity/detention hold on container.']
    });

    assert.deepEqual(evaluateReleaseEligibility({ ...base, condition_status: 'Damaged' }), {
        allowed: false,
        blockers: ['Container marked Damaged (IICL repair / QC required).']
    });
});

test('enforces and clears requested sanitization and KEPHIS clearance', () => {
    const unsanitized = { condition_status: 'Sound', cleaning_status: 'Swept_Clean', kephis_cleared: false };
    assert.deepEqual(
        evaluateReleaseEligibility(unsanitized, { requireSanitized: true, requireKephis: true }).blockers,
        [
            'Washed/Sanitized or Fumigated status required before release.',
            'KEPHIS phytosanitary/biosecurity clearance required before release.'
        ]
    );

    const cleared = { condition_status: 'Sound', cleaning_status: 'Washed_Sanitized', kephis_cleared: true };
    assert.deepEqual(
        evaluateReleaseEligibility(cleared, { requireSanitized: true, requireKephis: true }),
        { allowed: true, blockers: [] }
    );
});