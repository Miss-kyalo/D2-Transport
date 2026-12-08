const express = require('express');
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog,
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();

const workbenchReaders = [
    verifyToken,
    requireAnyDomainRole('Admin', 'Mechanic', 'GarageLead', 'FleetManager', 'Storekeeper', 'Auditor'),
];
const workbenchWriters = [
    verifyToken,
    requireAnyDomainRole('Admin', 'Mechanic', 'GarageLead', 'FleetManager'),
];
const storeWriters = [
    verifyToken,
    requireAnyDomainRole('Admin', 'Storekeeper', 'GarageLead'),
];

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

function positiveInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function failure(status, message) {
    return Object.assign(new Error(message), { status });
}

async function transaction(work) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('Failed to roll back shared workbench transaction:', rollbackError);
        }
        throw error;
    } finally {
        client.release();
    }
}

function sendError(res, error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Shared workbench error:', error);
    return res.status(500).json({ error: 'Shared workbench operation failed.' });
}

router.get('/shared-workbench', ...workbenchReaders, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);

        const [orders, jobCards, inventory, drivers, mechanics] = await Promise.all([
            pool.query(
                `SELECT wo.id, wo.wo_number, wo.department_source, wo.asset_type, wo.asset_identifier,
                        wo.status, wo.problem_description, wo.truck_id, wo.driver_id, wo.assigned_mechanic_id,
                        wo.job_card_id, jc.job_number AS linked_job_number,
                        jc.status AS linked_job_card_status,
                        COALESCE((SELECT COUNT(*)::int
                                  FROM inspection_pins_3d p
                                  JOIN users validator
                                    ON validator.id = p.created_by AND validator.tenant_id = p.tenant_id
                                  WHERE p.job_card_id = wo.job_card_id
                                    AND p.tenant_id = wo.tenant_id
                                    AND p.stage = 'DIAGNOSIS'
                                    AND validator.role IN ('Admin', 'Mechanic', 'GarageLead')), 0) AS diagnosis_pin_count,
                        t.plate_number AS truck_plate, t.model AS truck_model,
                        d.username AS driver_name, m.username AS mechanic_name
                 FROM garage_work_orders wo
                 LEFT JOIN job_cards jc ON jc.id = wo.job_card_id AND jc.tenant_id = wo.tenant_id
                 LEFT JOIN trucks t ON t.id = wo.truck_id AND t.tenant_id = wo.tenant_id
                 LEFT JOIN users d ON d.id = wo.driver_id AND d.tenant_id = wo.tenant_id
                 LEFT JOIN users m ON m.id = wo.assigned_mechanic_id AND m.tenant_id = wo.tenant_id
                 WHERE wo.tenant_id = $1
                 ORDER BY wo.created_at DESC, wo.id DESC`,
                [tenantId]
            ),
            pool.query(
                `SELECT jc.id, jc.job_number, jc.status,
                        COUNT(validator.id)::int AS diagnosis_pin_count
                 FROM job_cards jc
                 LEFT JOIN inspection_pins_3d p
                   ON p.job_card_id = jc.id AND p.tenant_id = jc.tenant_id AND p.stage = 'DIAGNOSIS'
                 LEFT JOIN users validator
                   ON validator.id = p.created_by
                  AND validator.tenant_id = p.tenant_id
                  AND validator.role IN ('Admin', 'Mechanic', 'GarageLead')
                 WHERE jc.tenant_id = $1
                 GROUP BY jc.id
                 ORDER BY jc.created_at DESC, jc.id DESC`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, sku, part_name, qty_on_hand, qty_reserved,
                        qty_on_hand - qty_reserved AS qty_available
                 FROM inventory_items
                 WHERE tenant_id = $1
                 ORDER BY part_name, id`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, username FROM users WHERE tenant_id = $1 AND role = 'Driver' ORDER BY username`,
                [tenantId]
            ),
            pool.query(
                `SELECT id, username
                 FROM users
                 WHERE tenant_id = $1 AND role IN ('Mechanic', 'GarageLead')
                 ORDER BY username`,
                [tenantId]
            ),
        ]);

        res.json(stripRestrictedFinanceFields({
            work_orders: orders.rows,
            job_cards: jobCards.rows,
            inventory: inventory.rows,
            drivers: drivers.rows,
            mechanics: mechanics.rows,
        }, actorRoles));
    } catch (error) {
        sendError(res, error);
    }
});

router.patch('/shared-workbench/:id/assignment', ...workbenchWriters, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const orderId = positiveInteger(req.params.id);
    const driverId = req.body.driver_id === null ? null : positiveInteger(req.body.driver_id);
    const mechanicId = req.body.mechanic_id === null ? null : positiveInteger(req.body.mechanic_id);

    if (!orderId || (req.body.driver_id !== null && !driverId) || (req.body.mechanic_id !== null && !mechanicId)) {
        return res.status(400).json({ error: 'Valid driver and mechanic selections are required.' });
    }

    try {
        const result = await pool.query(
            `UPDATE garage_work_orders
             SET driver_id = $1, assigned_mechanic_id = $2
             WHERE id = $3 AND tenant_id = $4
               AND ($1::integer IS NULL OR EXISTS (
                   SELECT 1 FROM users WHERE id = $1 AND tenant_id = $4 AND role = 'Driver'
               ))
               AND ($2::integer IS NULL OR EXISTS (
                   SELECT 1 FROM users WHERE id = $2 AND tenant_id = $4 AND role IN ('Mechanic', 'GarageLead')
               ))
             RETURNING id`,
            [driverId, mechanicId, orderId, tenantId]
        );
        if (!result.rowCount) {
            return res.status(400).json({ error: 'Work order, driver, or mechanic was not found.' });
        }

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'WORKBENCH_ASSIGNMENT_UPDATED',
            entityType: 'garage_work_orders',
            entityId: orderId,
            reason: 'Updated driver and mechanic assignment on work order',
            payload: { driver_id: driverId, assigned_mechanic_id: mechanicId },
        });

        res.json({ message: 'Work order assignments updated.' });
    } catch (error) {
        sendError(res, error);
    }
});

router.patch('/shared-workbench/:id/3d-job-card', ...workbenchWriters, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const orderId = positiveInteger(req.params.id);
    const jobCardId = positiveInteger(req.body?.job_card_id);
    if (!orderId || !jobCardId) {
        return res.status(400).json({ error: 'A valid work order and 3D job card are required.' });
    }

    try {
        const updated = await transaction(async (client) => {
            const order = await client.query(
                'SELECT job_card_id FROM garage_work_orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [orderId, tenantId]
            );
            if (!order.rowCount) throw failure(404, 'Work order not found.');

            const selectedJobCard = await client.query(
                'SELECT id FROM job_cards WHERE id = $1 AND tenant_id = $2',
                [jobCardId, tenantId]
            );
            if (!selectedJobCard.rowCount) throw failure(404, '3D job card not found.');

            if (Number(order.rows[0].job_card_id) !== jobCardId) {
                const processedParts = await client.query(
                    `SELECT 1 FROM garage_part_requests
                     WHERE work_order_id = $1 AND tenant_id = $2 AND status IN ('Reserved', 'Issued')
                     LIMIT 1`,
                    [orderId, tenantId]
                );
                if (processedParts.rowCount) {
                    throw failure(409, 'The linked 3D job card cannot change after parts are reserved or issued.');
                }
            }

            const result = await client.query(
                `UPDATE garage_work_orders SET job_card_id = $1
                 WHERE id = $2 AND tenant_id = $3 RETURNING job_card_id`,
                [jobCardId, orderId, tenantId]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'WORKBENCH_3D_JOB_CARD_LINKED',
                entityType: 'garage_work_orders',
                entityId: orderId,
                reason: `Linked 3D job card ${jobCardId} to work order ${orderId}`,
                payload: { job_card_id: jobCardId },
            });

            return result.rows[0];
        });
        return res.json({ message: '3D job card linked to the work order.', job_card_id: updated.job_card_id });
    } catch (error) {
        return sendError(res, error);
    }
});

router.get('/shared-workbench/:id/parts', ...workbenchReaders, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const orderId = positiveInteger(req.params.id);
    if (!orderId) return res.status(400).json({ error: 'A valid work order is required.' });
    try {
        const result = await pool.query(
            `SELECT r.*, i.part_name, i.sku, u.username AS requester_name
             FROM garage_part_requests r
             JOIN inventory_items i ON i.id = r.item_id AND i.tenant_id = r.tenant_id
             JOIN users u ON u.id = r.requested_by AND u.tenant_id = r.tenant_id
             WHERE r.work_order_id = $1 AND r.tenant_id = $2
             ORDER BY r.created_at DESC, r.id DESC`,
            [orderId, tenantId]
        );
        res.json({ requests: stripRestrictedFinanceFields(result.rows, actorRoles) });
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/shared-workbench/:id/parts', ...workbenchWriters, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const orderId = positiveInteger(req.params.id);
    const itemId = positiveInteger(req.body.item_id);
    const qty = positiveInteger(req.body.qty);
    if (!orderId || !itemId || !qty || qty > 2147483647) {
        return res.status(400).json({ error: 'A valid work order, inventory item and whole-number quantity are required.' });
    }
    try {
        const request = await transaction(async (client) => {
            const order = await client.query(
                'SELECT status FROM garage_work_orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [orderId, tenantId]
            );
            if (!order.rowCount) throw failure(404, 'Work order not found.');
            if (['Completed', 'Released'].includes(order.rows[0].status)) {
                throw failure(409, 'Parts cannot be requested for a completed work order.');
            }
            const item = await client.query(
                'SELECT id FROM inventory_items WHERE id = $1 AND tenant_id = $2',
                [itemId, tenantId]
            );
            if (!item.rowCount) throw failure(404, 'Inventory item not found.');

            const result = await client.query(
                `INSERT INTO garage_part_requests (tenant_id, work_order_id, item_id, qty, requested_by)
                 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
                [tenantId, orderId, itemId, qty, req.user.id]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'WORKBENCH_PART_REQUESTED',
                entityType: 'garage_part_requests',
                entityId: result.rows[0].id,
                reason: `Requested qty ${qty} of item ${itemId} for work order ${orderId}`,
                payload: { work_order_id: orderId, item_id: itemId, qty },
            });

            return result.rows[0];
        });
        res.status(201).json({ message: 'Part requested for storekeeper review.', request });
    } catch (error) {
        sendError(res, error);
    }
});

router.patch('/shared-workbench/parts/:id', ...storeWriters, async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const requestId = positiveInteger(req.params.id);
    const body = req.body || {};
    const action = body.action;
    const inspectionPinId = action === 'issue' ? positiveInteger(body.inspection_pin_id) : null;
    if (!requestId || !['reserve', 'reject', 'issue'].includes(action) || (action === 'issue' && !inspectionPinId)) {
        return res.status(400).json({ error: 'A valid parts request and action are required.' });
    }
    try {
        const request = await transaction(async (client) => {
            const lookup = await client.query(
                'SELECT work_order_id FROM garage_part_requests WHERE id = $1 AND tenant_id = $2',
                [requestId, tenantId]
            );
            if (!lookup.rowCount) throw failure(404, 'Parts request not found.');

            const order = await client.query(
                'SELECT status, billing_currency, job_card_id FROM garage_work_orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [lookup.rows[0].work_order_id, tenantId]
            );
            if (!order.rowCount) throw failure(404, 'Work order not found.');
            if (['Completed', 'Released'].includes(order.rows[0].status)) {
                throw failure(409, 'Work order is already completed.');
            }

            const result = await client.query(
                'SELECT * FROM garage_part_requests WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [requestId, tenantId]
            );
            const current = result.rows[0];
            if ((action === 'issue' && current.status !== 'Reserved') ||
                (action === 'reserve' && current.status !== 'Pending') ||
                (action === 'reject' && !['Pending', 'Reserved'].includes(current.status))) {
                throw failure(409, 'This parts request has already been processed.');
            }

            if (action === 'issue') {
                if (order.rows[0].status !== 'In Bay') {
                    throw failure(409, 'Parts can only be issued while the work order is In Bay.');
                }
                if (!order.rows[0].job_card_id) {
                    throw failure(409, 'Link a 3D job card to this work order before issuing parts.');
                }
                const pin = await client.query(
                    `SELECT p.id
                     FROM inspection_pins_3d p
                     JOIN job_cards jc ON jc.id = p.job_card_id AND jc.tenant_id = p.tenant_id
                     JOIN users validator ON validator.id = p.created_by AND validator.tenant_id = p.tenant_id
                     WHERE p.id = $1 AND p.job_card_id = $2 AND p.tenant_id = $3
                       AND p.stage = 'DIAGNOSIS' AND jc.status = 'IN_REPAIR'
                       AND validator.role IN ('Admin', 'Mechanic', 'GarageLead')`,
                    [inspectionPinId, order.rows[0].job_card_id, tenantId]
                );
                if (!pin.rowCount) {
                    throw failure(409, 'The linked job card must be IN_REPAIR and the selected pin must be a diagnosis-stage 3D validation on that card.');
                }
            }

            let unitCost = null;
            if (action !== 'reject' || current.status === 'Reserved') {
                const itemResult = await client.query(
                    'SELECT * FROM inventory_items WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                    [current.item_id, tenantId]
                );
                const item = itemResult.rows[0];
                if (!item) throw failure(404, 'Inventory item not found.');
                if (action === 'reserve' && current.qty > item.qty_on_hand - item.qty_reserved) {
                    throw failure(409, 'Insufficient available stock to reserve this request.');
                }
                if (action === 'issue' && (current.qty > item.qty_on_hand || current.qty > item.qty_reserved)) {
                    throw failure(409, 'Inventory quantities are inconsistent; the part was not issued.');
                }
                if (action === 'reject' && current.qty > item.qty_reserved) {
                    throw failure(409, 'Inventory reservation totals are inconsistent; the request was not rejected.');
                }
                if (action === 'reserve') {
                    await client.query(
                        'UPDATE inventory_items SET qty_reserved = qty_reserved + $1 WHERE id = $2 AND tenant_id = $3',
                        [current.qty, current.item_id, tenantId]
                    );
                } else if (action === 'issue') {
                    if (order.rows[0].billing_currency !== 'KES') {
                        throw failure(409, 'Parts cannot be issued to a non-KES work order without currency conversion.');
                    }
                    unitCost = item.unit_cost;
                    await client.query(
                        'UPDATE inventory_items SET qty_on_hand = qty_on_hand - $1, qty_reserved = qty_reserved - $1 WHERE id = $2 AND tenant_id = $3',
                        [current.qty, current.item_id, tenantId]
                    );
                    await client.query(
                        `UPDATE garage_work_orders
                         SET parts_cost = COALESCE(parts_cost, 0) + $1::integer * $2::numeric,
                             total_estimate = COALESCE(total_estimate, 0) + $1::integer * $2::numeric
                         WHERE id = $3 AND tenant_id = $4`,
                        [current.qty, unitCost, current.work_order_id, tenantId]
                    );
                } else {
                    await client.query(
                        'UPDATE inventory_items SET qty_reserved = qty_reserved - $1 WHERE id = $2 AND tenant_id = $3',
                        [current.qty, current.item_id, tenantId]
                    );
                }
                await client.query(
                    `INSERT INTO stock_movements (tenant_id, item_id, work_order_id, movement_type, qty, inspection_pin_id, actor_name)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [
                        tenantId,
                        current.item_id,
                        current.work_order_id,
                        action === 'reserve' ? 'RESERVED' : action === 'issue' ? 'ISSUED' : 'RELEASED',
                        current.qty,
                        inspectionPinId,
                        req.user.username,
                    ]
                );
            }

            const status = action === 'reserve' ? 'Reserved' : action === 'issue' ? 'Issued' : 'Rejected';
            const updated = await client.query(
                `UPDATE garage_part_requests SET status = $1,
                    reviewed_by = CASE WHEN $1 IN ('Reserved', 'Rejected') THEN $2 ELSE reviewed_by END,
                    reviewed_at = CASE WHEN $1 IN ('Reserved', 'Rejected') THEN NOW() ELSE reviewed_at END,
                    issued_by = CASE WHEN $1 = 'Issued' THEN $2 ELSE issued_by END,
                    issued_at = CASE WHEN $1 = 'Issued' THEN NOW() ELSE issued_at END,
                    unit_cost_at_issue = CASE WHEN $1 = 'Issued' THEN $3 ELSE unit_cost_at_issue END
                 WHERE id = $4 AND tenant_id = $5 RETURNING *`,
                [status, req.user.id, unitCost, requestId, tenantId]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: `WORKBENCH_PART_${status.toUpperCase()}`,
                entityType: 'garage_part_requests',
                entityId: requestId,
                reason: `Storekeeper ${action}d part request ${requestId}`,
                payload: {
                    work_order_id: current.work_order_id,
                    item_id: current.item_id,
                    qty: current.qty,
                    status,
                    inspection_pin_id: inspectionPinId,
                },
            });

            return updated.rows[0];
        });
        res.json({ message: `Parts request ${request.status.toLowerCase()}.`, request });
    } catch (error) {
        sendError(res, error);
    }
});

module.exports = router;