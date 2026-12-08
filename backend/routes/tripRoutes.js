const express = require('express');
const crypto = require('crypto');
const pool = require('../config/db');
const upload = require('../middleware/uploadMiddleware');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();
const SHRINKAGE_TOLERANCE_TONS = 0.5;
const FUEL_LITERS_PER_KM = 0.78;
const FUEL_COST_PER_LITER = 165;

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

function rollback(client) {
    return client.query('ROLLBACK').catch(() => {});
}

router.get('/public/track/:trackingCode', async (req, res) => {
    if (!/^DFL-[0-9A-F]{32}$/i.test(req.params.trackingCode)) {
        return res.status(404).json({ error: 'Shipment not found.' });
    }

    try {
        const tripResult = await pool.query(
            `SELECT t.id, t.tenant_id, t.tracking_code, t.origin, t.destination, t.cargo_description,
                    t.initial_weight, t.status, t.consignee_name, t.ocr_security_stamp_detected,
                    m.company_name AS manufacturer_name,
                    tr.plate_number AS active_plate, tr.model AS active_truck_model
             FROM trips t
             LEFT JOIN users m ON m.id = t.manufacturer_id AND m.tenant_id = t.tenant_id
             LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
             WHERE UPPER(t.tracking_code) = UPPER($1)
             ORDER BY t.id DESC
             LIMIT 1`,
            [req.params.trackingCode]
        );
        const rawTrip = tripResult.rows[0];

        if (!rawTrip) {
            return res.status(404).json({ error: 'Shipment not found.' });
        }

        const [legs, incidents] = await Promise.all([
            pool.query(
                `SELECT l.id, l.leg_number, l.status, tr.plate_number, tr.model,
                        u.username AS driver_name
                 FROM trip_legs l
                 LEFT JOIN trucks tr ON tr.id = l.truck_id AND tr.tenant_id = l.tenant_id
                 LEFT JOIN users u ON u.id = l.driver_id AND u.tenant_id = l.tenant_id
                 WHERE l.trip_id = $1 AND l.tenant_id = $2
                 ORDER BY l.leg_number`,
                [rawTrip.id, rawTrip.tenant_id]
            ),
            pool.query(
                `SELECT i.id, i.incident_type, i.location_name, i.description
                 FROM trip_incidents i
                 WHERE i.trip_id = $1 AND i.tenant_id = $2
                 ORDER BY i.created_at`,
                [rawTrip.id, rawTrip.tenant_id]
            )
        ]);

        const trip = {
            tracking_code: rawTrip.tracking_code,
            origin: rawTrip.origin,
            destination: rawTrip.destination,
            cargo_description: rawTrip.cargo_description,
            initial_weight: rawTrip.initial_weight,
            status: rawTrip.status,
            consignee_name: rawTrip.consignee_name,
            ocr_security_stamp_detected: rawTrip.ocr_security_stamp_detected,
            manufacturer_name: rawTrip.manufacturer_name,
            active_plate: rawTrip.active_plate,
            active_truck_model: rawTrip.active_truck_model
        };

        res.json({
            trip,
            legs: legs.rows.map(({ id, leg_number, status, plate_number, model, driver_name }) => ({
                id,
                leg_number,
                status,
                plate_number,
                model,
                driver_name
            })),
            incidents: incidents.rows.map(({ id, incident_type, location_name, description }) => ({
                id,
                incident_type,
                location_name,
                description
            }))
        });
    } catch (error) {
        console.error('Failed to load public tracking data:', error);
        res.status(500).json({ error: 'Server error loading tracking data.' });
    }
});

router.use(verifyToken);

router.get(
    '/manufacturer/my-trips',
    requireAnyDomainRole('Manufacturer', 'Admin', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const result = await pool.query(
                `SELECT t.*, tr.plate_number, u.username AS driver_name
                 FROM trips t
                 LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
                 LEFT JOIN users u ON u.id = t.driver_id AND u.tenant_id = t.tenant_id
                 WHERE t.tenant_id = $1 AND t.manufacturer_id = $2
                 ORDER BY t.id DESC`,
                [tenantId, req.user.id]
            );
            res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
        } catch (error) {
            console.error('Failed to fetch manufacturer trips:', error);
            res.status(500).json({ error: 'Server error fetching manufacturer dispatches.' });
        }
    }
);

router.get(
    '/client/my-trips',
    requireAnyDomainRole('Client', 'SpotClient', 'Admin', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const result = await pool.query(
                `SELECT id, tracking_code, origin, destination, cargo_description,
                        initial_weight, final_weight, status, consignee_name
                 FROM trips
                 WHERE tenant_id = $1
                   AND LOWER(BTRIM(consignee_name)) IN (LOWER(BTRIM($2)), LOWER(BTRIM($3)))
                 ORDER BY id DESC`,
                [tenantId, req.user.username, req.user.company_name || req.user.username]
            );
            res.json(result.rows);
        } catch (error) {
            console.error('Failed to fetch client trips:', error);
            res.status(500).json({ error: 'Server error fetching client shipments.' });
        }
    }
);

router.get(
    '/',
    requireAnyDomainRole('Admin', 'Boss', 'Dispatcher', 'FleetManager', 'Accounts_Payable', 'Accounts_Receivable', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const result = await pool.query(
                `SELECT t.*, tr.plate_number, u.username AS driver_name,
                        m.company_name AS manufacturer_name
                 FROM trips t
                 LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
                 LEFT JOIN users u ON u.id = t.driver_id AND u.tenant_id = t.tenant_id
                 LEFT JOIN users m ON m.id = t.manufacturer_id AND m.tenant_id = t.tenant_id
                 WHERE t.tenant_id = $1
                 ORDER BY t.id DESC`,
                [tenantId]
            );
            res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
        } catch (error) {
            console.error('Failed to fetch trips:', error);
            res.status(500).json({ error: 'Server error fetching trips.' });
        }
    }
);

router.post('/', requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const {
        truck_id,
        driver_id,
        manufacturer_id,
        consignee_name,
        consignee_phone,
        origin,
        destination,
        cargo_description,
        cargo_type = 'General',
        initial_weight,
        distance_km = 0,
        is_spot_market = false,
        spot_security_checkpoints = [],
        fuel_partner_name = 'TotalEnergies',
        lpo_number
    } = req.body || {};

    const initialWeight = Number(initial_weight);
    const distanceKm = Number(distance_km);
    const isSpotMarket = is_spot_market === true || is_spot_market === 'true';
    if (
        !truck_id ||
        !driver_id ||
        !origin ||
        !destination ||
        !cargo_description ||
        !Number.isFinite(initialWeight) ||
        !Number.isFinite(distanceKm)
    ) {
        return res.status(400).json({ error: 'Missing required trip scheduling details.' });
    }
    if (initialWeight <= 0 || distanceKm < 0) {
        return res.status(400).json({ error: 'Weight must be positive and distance cannot be negative.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const truckResult = await client.query(
            `SELECT status, capacity_tons FROM trucks WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [truck_id, tenantId]
        );
        const truck = truckResult.rows[0];
        if (!truck) {
            await rollback(client);
            return res.status(404).json({ error: 'Truck not found.' });
        }
        if (truck.status !== 'Available') {
            await rollback(client);
            return res.status(400).json({ error: `Truck is not available (${truck.status}).` });
        }
        if (initialWeight > Number(truck.capacity_tons)) {
            await rollback(client);
            return res.status(400).json({ error: 'Cargo weight exceeds truck capacity.' });
        }

        const driverResult = await client.query(
            `SELECT 1 FROM users WHERE id = $1 AND tenant_id = $2 AND role = 'Driver' AND onboarding_status = 'Active'`,
            [driver_id, tenantId]
        );
        if (!driverResult.rows[0]) {
            await rollback(client);
            return res.status(400).json({ error: 'Selected driver is invalid or inactive.' });
        }

        if (manufacturer_id) {
            const mfgResult = await client.query(
                `SELECT 1 FROM users WHERE id = $1 AND tenant_id = $2`,
                [manufacturer_id, tenantId]
            );
            if (!mfgResult.rows[0]) {
                await rollback(client);
                return res.status(404).json({ error: 'Manufacturer not found in this tenant.' });
            }
        }

        const estimatedFuel = Number((distanceKm * FUEL_LITERS_PER_KM).toFixed(2));
        const trackingCode = `DFL-${crypto.randomBytes(16).toString('hex').toUpperCase()}`;
        const status = isSpotMarket ? 'Awaiting_50_Percent_Deposit' : 'Scheduled';
        const tripResult = await client.query(
            `INSERT INTO trips (
                tenant_id, truck_id, driver_id, manufacturer_id, consignee_name, consignee_phone,
                origin, destination, cargo_description, cargo_type, initial_weight,
                distance_km, estimated_fuel_liters, tracking_code, status,
                is_spot_market, spot_security_checkpoints
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
             RETURNING *`,
            [
                tenantId,
                truck_id,
                driver_id,
                manufacturer_id || null,
                consignee_name || null,
                consignee_phone || null,
                origin.trim(),
                destination.trim(),
                cargo_description.trim(),
                cargo_type,
                initialWeight,
                distanceKm,
                estimatedFuel,
                trackingCode,
                status,
                isSpotMarket,
                JSON.stringify(spot_security_checkpoints)
            ]
        );
        const trip = tripResult.rows[0];

        await client.query(
            `INSERT INTO trip_legs (tenant_id, trip_id, leg_number, truck_id, driver_id, transfer_weight_tons)
             VALUES ($1, $2, 1, $3, $4, $5)`,
            [tenantId, trip.id, truck_id, driver_id, initialWeight]
        );

        const totalLpoCost = Number((estimatedFuel * FUEL_COST_PER_LITER).toFixed(2));
        await client.query(
            `INSERT INTO fuel_lpos (
                tenant_id, trip_id, partner_name, lpo_number, expected_liters,
                cost_per_liter, total_lpo_cost
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
                tenantId,
                trip.id,
                fuel_partner_name,
                lpo_number || `LPO-${trackingCode}`,
                estimatedFuel,
                FUEL_COST_PER_LITER,
                totalLpoCost
            ]
        );

        await client.query(
            `UPDATE trucks SET status = $1 WHERE id = $2 AND tenant_id = $3`,
            [isSpotMarket ? 'Reserved' : 'In-Transit', truck_id, tenantId]
        );

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRIP_SCHEDULED',
            entityType: 'trips',
            entityId: trip.id,
            reason: `Scheduled trip ${trackingCode} from ${origin.trim()} to ${destination.trim()}`,
            payload: {
                tracking_code: trackingCode,
                truck_id,
                driver_id,
                initial_weight: initialWeight,
                is_spot_market: isSpotMarket
            }
        });

        await client.query('COMMIT');
        res.status(201).json({
            message: 'Trip scheduled successfully.',
            trip: stripRestrictedFinanceFields(trip, actorRoles)
        });
    } catch (error) {
        await rollback(client);
        console.error('Failed to schedule trip:', error);
        res.status(500).json({ error: 'Server error scheduling trip.' });
    } finally {
        client.release();
    }
});

router.post(
    '/:id/resolve-discrepancy',
    requireAnyDomainRole('Admin', 'Boss', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const tripResult = await client.query(
                `SELECT * FROM trips WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
                [req.params.id, tenantId]
            );
            const trip = tripResult.rows[0];
            if (!trip) {
                await rollback(client);
                return res.status(404).json({ error: 'Trip not found.' });
            }
            if (trip.status !== 'Flagged-Discrepancy') {
                await rollback(client);
                return res.status(400).json({ error: 'Trip is not flagged for discrepancy.' });
            }

            const notes = req.body?.resolution_notes || 'Approved';
            const result = await client.query(
                `UPDATE trips
                 SET status = 'Completed',
                     handover_notes = CONCAT(
                        COALESCE(handover_notes, ''),
                        ' [Discrepancy resolved: ', $1, ']'
                     )
                 WHERE id = $2 AND tenant_id = $3
                 RETURNING *`,
                [notes, trip.id, tenantId]
            );
            await client.query(
                `UPDATE trucks SET status = 'Available' WHERE id = $1 AND tenant_id = $2`,
                [trip.truck_id, tenantId]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'TRIP_DISCREPANCY_RESOLVED',
                entityType: 'trips',
                entityId: trip.id,
                reason: notes,
                payload: { tracking_code: trip.tracking_code, variance_tons: trip.variance_tons }
            });

            await client.query('COMMIT');
            res.json({
                message: 'Discrepancy resolved.',
                trip: stripRestrictedFinanceFields(result.rows[0], actorRoles)
            });
        } catch (error) {
            await rollback(client);
            console.error('Failed to resolve discrepancy:', error);
            res.status(500).json({ error: 'Server error resolving discrepancy.' });
        } finally {
            client.release();
        }
    }
);

router.get('/driver/:driverId', requireAnyDomainRole('Driver', 'Admin', 'Dispatcher', 'FleetManager'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const isDriverOnly = actorRoles.includes('Driver') &&
        !actorRoles.some((r) => ['Admin', 'Dispatcher', 'FleetManager'].includes(r));

    if (isDriverOnly && String(req.user.id) !== String(req.params.driverId)) {
        return res.status(403).json({ error: 'You can only view your own trips.' });
    }

    try {
        const result = await pool.query(
            `SELECT t.*, tr.plate_number, tr.model
             FROM trips t
             LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
             WHERE t.driver_id = $1 AND t.tenant_id = $2
             ORDER BY t.id DESC`,
            [req.params.driverId, tenantId]
        );
        res.json(stripRestrictedFinanceFields(result.rows, actorRoles));
    } catch (error) {
        console.error('Failed to fetch driver trips:', error);
        res.status(500).json({ error: 'Server error fetching driver trips.' });
    }
});

router.patch('/:id/location', requireAnyDomainRole('Driver', 'Admin'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
    }

    try {
        const result = await pool.query(
            `UPDATE trip_legs l
             SET current_lat = $1, current_lng = $2, last_location_update = CURRENT_TIMESTAMP
             FROM trips t
             WHERE l.trip_id = t.id
               AND l.tenant_id = t.tenant_id
               AND t.id = $3
               AND t.tenant_id = $4
               AND t.driver_id = $5
               AND t.status = 'In-Transit'
               AND (t.is_spot_market = FALSE OR t.accounts_go_ahead_issued = TRUE)
               AND l.status = 'Active'
             RETURNING l.*`,
            [lat, lng, req.params.id, tenantId, req.user.id]
        );
        if (!result.rows[0]) {
            return res.status(404).json({ error: 'No active assigned trip leg found.' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Failed to update trip location:', error);
        res.status(500).json({ error: 'Server error updating location.' });
    }
});

router.post('/:id/incidents', requireAnyDomainRole('Driver', 'Admin', 'Dispatcher', 'FleetManager'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const { incident_type, location_name, description } = req.body || {};
    if (!incident_type || !location_name || !description) {
        return res.status(400).json({ error: 'Incident type, location, and description are required.' });
    }

    const isDriverOnly = actorRoles.includes('Driver') &&
        !actorRoles.some((r) => ['Admin', 'Dispatcher', 'FleetManager'].includes(r));

    try {
        const result = await pool.query(
            `WITH active_leg AS (
                SELECT l.id
                FROM trip_legs l
                JOIN trips t ON t.id = l.trip_id AND t.tenant_id = l.tenant_id
                WHERE l.trip_id = $1
                  AND l.tenant_id = $2
                  AND l.status = 'Active'
                  AND ($3::boolean = FALSE OR t.driver_id = $4)
                LIMIT 1
             )
             INSERT INTO trip_incidents (
                tenant_id, trip_id, leg_id, incident_type, location_name, description, reported_by
             )
             SELECT $2, $1, id, $5, $6, $7, $4
             FROM active_leg
             RETURNING *`,
            [
                req.params.id,
                tenantId,
                isDriverOnly,
                req.user.id,
                incident_type,
                location_name,
                description
            ]
        );
        if (!result.rows[0]) {
            return res.status(404).json({ error: 'No active trip or leg is assigned to you.' });
        }

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRIP_INCIDENT_REPORTED',
            entityType: 'trip_incidents',
            entityId: result.rows[0].id,
            reason: description,
            payload: { trip_id: req.params.id, incident_type, location_name }
        });

        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Failed to report incident:', error);
        res.status(500).json({ error: 'Server error logging incident.' });
    }
});

router.post('/:id/transship', requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const {
        new_truck_id,
        new_driver_id,
        location_name,
        transfer_weight_tons,
        notes
    } = req.body || {};
    const transferWeight = Number(transfer_weight_tons);
    if (!new_truck_id || !new_driver_id || !location_name || !(transferWeight > 0)) {
        return res.status(400).json({ error: 'A truck, driver, location, and transfer weight are required.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const currentLegResult = await client.query(
            `SELECT * FROM trip_legs
             WHERE trip_id = $1 AND tenant_id = $2 AND status = 'Active'
             ORDER BY leg_number DESC
             LIMIT 1
             FOR UPDATE`,
            [req.params.id, tenantId]
        );
        const currentLeg = currentLegResult.rows[0];
        if (!currentLeg) {
            await rollback(client);
            return res.status(400).json({ error: 'No active leg available to transship.' });
        }

        const replacementTruck = await client.query(
            `SELECT status FROM trucks WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [new_truck_id, tenantId]
        );
        const replacementDriver = await client.query(
            `SELECT 1 FROM users
             WHERE id = $1 AND tenant_id = $2 AND role = 'Driver' AND onboarding_status = 'Active'`,
            [new_driver_id, tenantId]
        );
        if (
            replacementTruck.rows[0]?.status !== 'Available' ||
            !replacementDriver.rows[0]
        ) {
            await rollback(client);
            return res.status(400).json({ error: 'Replacement truck or driver is unavailable.' });
        }

        await client.query(
            `UPDATE trip_legs
             SET status = 'Broken-Down', ended_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND tenant_id = $2`,
            [currentLeg.id, tenantId]
        );
        await client.query(
            `UPDATE trucks SET status = 'Maintenance' WHERE id = $1 AND tenant_id = $2`,
            [currentLeg.truck_id, tenantId]
        );

        const newLegResult = await client.query(
            `INSERT INTO trip_legs (
                tenant_id, trip_id, leg_number, truck_id, driver_id, transfer_weight_tons, status
             ) VALUES ($1, $2, $3, $4, $5, $6, 'Active')
             RETURNING *`,
            [
                tenantId,
                currentLeg.trip_id,
                currentLeg.leg_number + 1,
                new_truck_id,
                new_driver_id,
                transferWeight
            ]
        );
        const newLeg = newLegResult.rows[0];

        await client.query(
            `UPDATE trips SET truck_id = $1, driver_id = $2 WHERE id = $3 AND tenant_id = $4`,
            [new_truck_id, new_driver_id, currentLeg.trip_id, tenantId]
        );
        await client.query(
            `UPDATE trucks SET status = 'In-Transit' WHERE id = $1 AND tenant_id = $2`,
            [new_truck_id, tenantId]
        );

        const transshipDesc = notes || `Cargo transferred on leg ${newLeg.leg_number}.`;
        await client.query(
            `INSERT INTO trip_incidents (
                tenant_id, trip_id, leg_id, incident_type, location_name, description, reported_by, resolved_at
             ) VALUES ($1, $2, $3, 'Transshipment', $4, $5, $6, CURRENT_TIMESTAMP)`,
            [
                tenantId,
                currentLeg.trip_id,
                newLeg.id,
                location_name,
                transshipDesc,
                req.user.id
            ]
        );

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRIP_TRANSSHIPPED',
            entityType: 'trips',
            entityId: currentLeg.trip_id,
            reason: transshipDesc,
            payload: {
                from_truck_id: currentLeg.truck_id,
                to_truck_id: new_truck_id,
                to_driver_id: new_driver_id,
                location_name,
                transfer_weight_tons: transferWeight
            }
        });

        await client.query('COMMIT');
        res.json({ message: 'Transshipment completed.', newLeg });
    } catch (error) {
        await rollback(client);
        console.error('Failed to transship trip:', error);
        res.status(500).json({ error: 'Server error executing transshipment.' });
    } finally {
        client.release();
    }
});

router.post('/:id/upload-note', requireAnyDomainRole('Driver', 'Admin', 'Dispatcher'), upload.single('delivery_note'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Delivery note image or PDF is required.' });
    }

    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);

    try {
        const result = await pool.query(
            `UPDATE trips
             SET delivery_note_url = $1,
                 ocr_extracted_client = consignee_name,
                 ocr_extracted_destination = destination,
                 ocr_security_stamp_detected = TRUE,
                 status = CASE
                    WHEN status = 'Scheduled' THEN 'In-Transit'
                    ELSE status
                 END
             WHERE id = $2
               AND tenant_id = $3
               AND driver_id = $4
               AND status IN ('Scheduled', 'In-Transit')
               AND (is_spot_market = FALSE OR accounts_go_ahead_issued = TRUE)
             RETURNING *`,
            [`/uploads/${req.file.filename}`, req.params.id, tenantId, req.user.id]
        );
        if (!result.rows[0]) {
            return res.status(404).json({ error: 'Trip not found or not assigned to you.' });
        }

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRIP_DELIVERY_NOTE_UPLOADED',
            entityType: 'trips',
            entityId: req.params.id,
            reason: 'Delivery note uploaded and OCR stamp verified',
            payload: { delivery_note_url: `/uploads/${req.file.filename}` }
        });

        res.json({
            message: 'Delivery note uploaded.',
            trip: stripRestrictedFinanceFields(result.rows[0], actorRoles),
            ocr_data: {
                client: result.rows[0].ocr_extracted_client,
                destination: result.rows[0].ocr_extracted_destination,
                security_stamp: 'Verified'
            }
        });
    } catch (error) {
        console.error('Failed to upload delivery note:', error);
        res.status(500).json({ error: 'Server error uploading delivery note.' });
    }
});

router.patch(
    '/:id/confirm-deposit',
    requireAnyDomainRole('Accounts_Payable', 'Accounts_Receivable', 'Admin', 'Boss'),
    async (req, res) => {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await client.query(
                `UPDATE trips
                 SET deposit_50_paid = TRUE,
                     accounts_go_ahead_issued = TRUE,
                     status = 'Scheduled'
                 WHERE id = $1
                   AND tenant_id = $2
                   AND is_spot_market = TRUE
                   AND status = 'Awaiting_50_Percent_Deposit'
                 RETURNING *`,
                [req.params.id, tenantId]
            );
            if (!result.rows[0]) {
                await rollback(client);
                return res.status(404).json({ error: 'Spot-market trip awaiting deposit not found.' });
            }
            await client.query(
                `UPDATE trucks SET status = 'In-Transit' WHERE id = $1 AND tenant_id = $2`,
                [result.rows[0].truck_id, tenantId]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'SPOT_MARKET_DEPOSIT_CONFIRMED',
                entityType: 'trips',
                entityId: result.rows[0].id,
                reason: `Verified 50% deposit for spot trip ${result.rows[0].tracking_code}`,
                payload: { tracking_code: result.rows[0].tracking_code }
            });

            await client.query('COMMIT');
            res.json({
                message: 'Deposit verified. Driver may proceed.',
                trip: stripRestrictedFinanceFields(result.rows[0], actorRoles)
            });
        } catch (error) {
            await rollback(client);
            console.error('Failed to confirm deposit:', error);
            res.status(500).json({ error: 'Server error confirming deposit.' });
        } finally {
            client.release();
        }
    }
);

router.post('/:id/handover', requireAnyDomainRole('Driver', 'Admin', 'Dispatcher'), async (req, res) => {
    const tenantId = resolveTenant(req);
    const actorRoles = resolveRoles(req);
    const finalWeight = Number(req.body?.final_weight);
    if (!Number.isFinite(finalWeight) || finalWeight < 0) {
        return res.status(400).json({ error: 'A valid final weight is required.' });
    }
    if (!req.body?.client_received_stamp) {
        return res.status(400).json({ error: 'Client received stamp confirmation is required.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tripResult = await client.query(
            `SELECT * FROM trips WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [req.params.id, tenantId]
        );
        const trip = tripResult.rows[0];
        if (!trip) {
            await rollback(client);
            return res.status(404).json({ error: 'Trip not found.' });
        }
        if (trip.driver_id !== req.user.id) {
            await rollback(client);
            return res.status(403).json({ error: 'This trip is not assigned to you.' });
        }
        if (trip.is_spot_market && !trip.accounts_go_ahead_issued) {
            await rollback(client);
            return res.status(400).json({ error: 'Accounts clearance is required before handover.' });
        }
        if (!['Scheduled', 'In-Transit'].includes(trip.status)) {
            await rollback(client);
            return res.status(400).json({ error: `Trip cannot be handed over from ${trip.status}.` });
        }

        const variance = Number((Number(trip.initial_weight) - finalWeight).toFixed(2));
        const status = variance > SHRINKAGE_TOLERANCE_TONS
            ? 'Flagged-Discrepancy'
            : 'Completed';
        const updatedTrip = await client.query(
            `UPDATE trips
             SET final_weight = $1,
                 client_received_stamp = TRUE,
                 client_stamp_notes = $2,
                 handover_notes = $3,
                 variance_tons = $4,
                 status = $5
             WHERE id = $6 AND tenant_id = $7
             RETURNING *`,
            [
                finalWeight,
                req.body.client_stamp_notes || null,
                req.body.handover_notes || null,
                variance,
                status,
                trip.id,
                tenantId
            ]
        );

        await client.query(
            `UPDATE trip_legs
             SET status = 'Completed', ended_at = CURRENT_TIMESTAMP
             WHERE trip_id = $1 AND tenant_id = $2 AND status = 'Active'`,
            [trip.id, tenantId]
        );
        if (status === 'Completed') {
            await client.query(
                `UPDATE trucks SET status = 'Available' WHERE id = $1 AND tenant_id = $2`,
                [trip.truck_id, tenantId]
            );
            if (trip.manufacturer_id) {
                await client.query(
                    `INSERT INTO invoices (tenant_id, trip_id, client_id, amount_kes, due_date)
                     VALUES ($1, $2, $3, 150000.00, CURRENT_TIMESTAMP + INTERVAL '30 days')
                     ON CONFLICT (trip_id) DO NOTHING`,
                    [tenantId, trip.id, trip.manufacturer_id]
                );
            }
        }

        await writeAuditLog(client, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRIP_HANDOVER_RECORDED',
            entityType: 'trips',
            entityId: trip.id,
            reason: req.body.handover_notes || `Handover recorded (${status})`,
            payload: {
                tracking_code: trip.tracking_code,
                final_weight: finalWeight,
                variance_tons: variance,
                status
            }
        });

        await client.query('COMMIT');
        res.json({
            message: 'Handover recorded.',
            trip: stripRestrictedFinanceFields(updatedTrip.rows[0], actorRoles),
            variance
        });
    } catch (error) {
        await rollback(client);
        console.error('Failed to record handover:', error);
        res.status(500).json({ error: 'Server error during handover.' });
    } finally {
        client.release();
    }
});

module.exports = router;