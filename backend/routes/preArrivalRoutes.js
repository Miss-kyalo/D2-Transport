const express = require('express');
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.use(verifyToken);

router.get(
    '/pre-arrival-trucks',
    requireAnyDomainRole('Driver', 'Admin', 'FleetManager', 'Dispatcher'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const result = await pool.query(
                `SELECT id, plate_number, model
                 FROM trucks
                 WHERE tenant_id = $1
                 ORDER BY plate_number`,
                [tenantId]
            );
            res.json({ trucks: result.rows });
        } catch (error) {
            console.error('Failed to load pre-arrival trucks:', error);
            res.status(500).json({ error: 'Failed to load trucks for the alert.' });
        }
    }
);

router.post(
    '/pre-arrival-alerts',
    requireAnyDomainRole('Driver', 'Admin', 'FleetManager', 'Dispatcher'),
    async (req, res) => {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const {
            truck_id,
            current_odometer,
            fault_system,
            driver_description,
            requested_spares,
            reported_for_name
        } = req.body || {};
        const truckId = Number(truck_id);
        const odometer = Number(current_odometer);

        if (!Number.isSafeInteger(truckId) || truckId < 1 ||
            current_odometer === '' || current_odometer === null || current_odometer === undefined ||
            !Number.isFinite(odometer) || odometer < 0 || odometer > 99999999999.9 ||
            typeof fault_system !== 'string' || !fault_system.trim() || fault_system.trim().length > 60 ||
            typeof driver_description !== 'string' || !driver_description.trim() ||
            (requested_spares != null && typeof requested_spares !== 'string') ||
            (reported_for_name != null && (typeof reported_for_name !== 'string' || reported_for_name.trim().length > 120))) {
            return res.status(400).json({
                error: 'A valid truck, odometer, fault system, description and reporting-for name are required.'
            });
        }

        try {
            const trimmedFault = fault_system.trim();
            const trimmedDesc = driver_description.trim();
            const trimmedSpares = requested_spares?.trim() || null;
            const trimmedReportedFor = reported_for_name?.trim() || null;

            const result = await pool.query(
                `INSERT INTO driver_pre_arrival_alerts
                    (tenant_id, truck_id, driver_id, current_odometer, fault_system, driver_description, requested_spares, reported_for_name)
                 SELECT tenant_id, id, $2, $3, $4, $5, $6, $7
                 FROM trucks
                 WHERE id = $1 AND tenant_id = $8
                 RETURNING id`,
                [
                    truckId,
                    req.user.id,
                    odometer,
                    trimmedFault,
                    trimmedDesc,
                    trimmedSpares,
                    trimmedReportedFor,
                    tenantId
                ]
            );

            if (!result.rowCount) {
                return res.status(404).json({ error: 'Truck not found.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PRE_ARRIVAL_ALERT_CREATED',
                entityType: 'driver_pre_arrival_alerts',
                entityId: result.rows[0].id,
                reason: trimmedDesc,
                payload: {
                    truck_id: truckId,
                    current_odometer: odometer,
                    fault_system: trimmedFault,
                    requested_spares: trimmedSpares,
                    reported_for_name: trimmedReportedFor
                }
            });

            res.status(201).json({
                message: 'Pre-arrival alert sent to the garage and storekeeper.',
                id: result.rows[0].id
            });
        } catch (error) {
            console.error('Failed to submit pre-arrival alert:', error);
            res.status(500).json({ error: 'Failed to submit pre-arrival alert.' });
        }
    }
);

router.get(
    '/pre-arrival-alerts',
    requireAnyDomainRole('Admin', 'FleetManager', 'Storekeeper', 'Mechanic', 'GarageLead', 'Boss', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const result = await pool.query(
                `SELECT a.id, a.current_odometer, a.fault_system, a.driver_description, a.requested_spares,
                        a.reported_for_name, a.status, a.kit_prepared, a.created_at,
                        t.plate_number, u.username AS reporter_name
                 FROM driver_pre_arrival_alerts a
                 LEFT JOIN trucks t ON t.id = a.truck_id AND t.tenant_id = a.tenant_id
                 LEFT JOIN users u ON u.id = a.driver_id AND u.tenant_id = a.tenant_id
                 WHERE a.tenant_id = $1 AND a.status <> 'Arrived & Closed'
                 ORDER BY a.created_at DESC, a.id DESC`,
                [tenantId]
            );
            res.json({ alerts: result.rows });
        } catch (error) {
            console.error('Failed to load pre-arrival alerts:', error);
            res.status(500).json({ error: 'Failed to load pre-arrival alerts.' });
        }
    }
);

router.patch(
    '/pre-arrival-alerts/:id/prep',
    requireAnyDomainRole('Admin', 'Storekeeper', 'GarageLead', 'FleetManager'),
    async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ error: 'A valid alert ID is required.' });
        }

        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);

        try {
            const result = await pool.query(
                `UPDATE driver_pre_arrival_alerts
                 SET kit_prepared = TRUE, status = 'Spares Staged', prepared_by = $1
                 WHERE id = $2 AND tenant_id = $3 AND status = 'Incoming'
                 RETURNING id, truck_id, fault_system`,
                [req.user.id, id, tenantId]
            );
            if (!result.rowCount) {
                return res.status(409).json({ error: 'Alert not found or already staged.' });
            }

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'PRE_ARRIVAL_ALERT_STAGED',
                entityType: 'driver_pre_arrival_alerts',
                entityId: id,
                reason: 'Staged requested spares for incoming pre-arrival alert',
                payload: {
                    truck_id: result.rows[0].truck_id,
                    fault_system: result.rows[0].fault_system,
                    status: 'Spares Staged'
                }
            });

            res.json({ message: 'Spares preparation recorded.' });
        } catch (error) {
            console.error('Failed to stage pre-arrival alert:', error);
            res.status(500).json({ error: 'Failed to stage pre-arrival alert.' });
        }
    }
);

module.exports = router;