const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateKenyaPayroll2026 } = require('../utils/kenyaPayroll2026');

test('salary advance is included in deductions before calculating the bank payment', () => {
    const withoutAdvance = calculateKenyaPayroll2026({
        basicPay: 60000,
        housingAllowance: 5000,
        offDaysPaid: 2,
        offDayRate: 1000
    });
    const withZeroAdvance = calculateKenyaPayroll2026({
        basicPay: 60000,
        housingAllowance: 5000,
        offDaysPaid: 2,
        offDayRate: 1000,
        salaryAdvance: 0
    });
    const withAdvance = calculateKenyaPayroll2026({
        basicPay: 60000,
        housingAllowance: 5000,
        offDaysPaid: 2,
        offDayRate: 1000,
        salaryAdvance: 1250
    });

    assert.equal(withoutAdvance.salary_advance, 0);
    assert.deepEqual(withZeroAdvance, withoutAdvance);
    assert.equal(withAdvance.salary_advance, 1250);
    assert.equal(withAdvance.total_deductions, withoutAdvance.total_deductions + 1250);
    assert.equal(withAdvance.net_pay, withoutAdvance.net_pay - 1250);
});