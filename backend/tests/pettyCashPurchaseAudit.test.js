const test = require('node:test');
const assert = require('node:assert/strict');
const { comparePurchaseItems } = require('../utils/pettyCashPurchaseAudit');

test('planned purchase comparison ignores item-name case and punctuation when matched', () => {
    const discrepancies = comparePurchaseItems(
        [{ id: 1, item_name: 'Air-Valve KDK', requested_quantity: '2', expected_unit_price: '150' }],
        [{
            requested_item_id: '1',
            item_name: 'air valve kdk',
            actual_quantity: '2',
            actual_unit_price: '150',
            supplier_name: 'Vendor'
        }]
    );

    assert.deepEqual(discrepancies, []);
});

test('planned purchase comparison reports missing, substituted, quantity, price, and unplanned items', () => {
    const discrepancies = comparePurchaseItems(
        [
            { id: 1, item_name: 'Air Valve', requested_quantity: '2', expected_unit_price: '100' },
            { id: 2, item_name: 'Brake Pad', requested_quantity: '1', expected_unit_price: null }
        ],
        [
            {
                requested_item_id: 1,
                item_name: 'Valve Assembly',
                actual_quantity: '1',
                actual_unit_price: '125',
                supplier_name: 'Vendor'
            },
            {
                requested_item_id: null,
                item_name: 'Extra Bolt',
                actual_quantity: '1',
                actual_unit_price: '10',
                supplier_name: 'Vendor'
            }
        ]
    );

    assert.deepEqual(discrepancies.map((item) => item.type), [
        'unplanned',
        'quantity',
        'substitution',
        'price',
        'missing'
    ]);
});
