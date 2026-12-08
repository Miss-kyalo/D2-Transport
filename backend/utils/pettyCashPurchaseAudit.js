function normalizeItemName(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function loadPurchaseLines(database, voucherIds) {
    const ids = [...new Set(voucherIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
    const byVoucher = new Map(ids.map((id) => [id, { requested: [], actual: [] }]));
    if (ids.length === 0) return byVoucher;

    const [requestedResult, actualResult] = await Promise.all([
        database.query(
            `SELECT id, voucher_id, item_name, requested_quantity, expected_unit_price
             FROM petty_cash_requested_items
             WHERE voucher_id = ANY($1::integer[])
             ORDER BY voucher_id, id`,
            [ids]
        ),
        database.query(
            `SELECT id, voucher_id, requested_item_id, item_name, actual_quantity, actual_unit_price, supplier_name
             FROM petty_cash_actual_items
             WHERE voucher_id = ANY($1::integer[])
             ORDER BY voucher_id, id`,
            [ids]
        )
    ]);

    for (const item of requestedResult.rows) {
        byVoucher.get(Number(item.voucher_id))?.requested.push(item);
    }
    for (const item of actualResult.rows) {
        byVoucher.get(Number(item.voucher_id))?.actual.push(item);
    }
    return byVoucher;
}

function comparePurchaseItems(requestedItems, actualItems) {
    const discrepancies = [];
    const actualByRequest = new Map();
    for (const actual of actualItems) {
        if (actual.requested_item_id === null || actual.requested_item_id === undefined) {
            discrepancies.push({
                type: 'unplanned',
                item_name: actual.item_name,
                message: `${actual.item_name} was purchased but was not on the request.`
            });
            continue;
        }
        const key = Number(actual.requested_item_id);
        const rows = actualByRequest.get(key) || [];
        rows.push(actual);
        actualByRequest.set(key, rows);
    }

    for (const requested of requestedItems) {
        const actualRows = actualByRequest.get(Number(requested.id)) || [];
        if (actualRows.length === 0) {
            discrepancies.push({
                type: 'missing',
                item_name: requested.item_name,
                message: `${requested.item_name} was requested but no purchase was recorded.`
            });
            continue;
        }

        const requestedQuantity = Number(requested.requested_quantity);
        const actualQuantity = actualRows.reduce((total, item) => total + Number(item.actual_quantity), 0);
        if (Math.abs(actualQuantity - requestedQuantity) > 0.01) {
            discrepancies.push({
                type: 'quantity',
                item_name: requested.item_name,
                requested_quantity: requestedQuantity,
                actual_quantity: actualQuantity,
                message: `${requested.item_name}: requested ${requestedQuantity}, bought ${actualQuantity}.`
            });
        }

        const unexpectedNames = actualRows.filter(
            (item) => normalizeItemName(item.item_name) !== normalizeItemName(requested.item_name)
        );
        if (unexpectedNames.length) {
            discrepancies.push({
                type: 'substitution',
                item_name: requested.item_name,
                actual_item_names: [...new Set(unexpectedNames.map((item) => item.item_name))],
                message: `${requested.item_name} was replaced with a different item.`
            });
        }

        if (requested.expected_unit_price !== null && requested.expected_unit_price !== undefined && actualQuantity > 0) {
            const actualTotal = actualRows.reduce(
                (total, item) => total + Number(item.actual_quantity) * Number(item.actual_unit_price),
                0
            );
            const actualAveragePrice = actualTotal / actualQuantity;
            const expectedPrice = Number(requested.expected_unit_price);
            if (Math.abs(actualAveragePrice - expectedPrice) > 0.01) {
                discrepancies.push({
                    type: 'price',
                    item_name: requested.item_name,
                    expected_unit_price: expectedPrice,
                    actual_unit_price: actualAveragePrice,
                    message: `${requested.item_name}: expected ${expectedPrice.toFixed(2)} per unit, bought at ${actualAveragePrice.toFixed(2)}.`
                });
            }
        }
    }

    return discrepancies;
}

module.exports = { comparePurchaseItems, loadPurchaseLines };
