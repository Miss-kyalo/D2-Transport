const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');
const { validateIso6346, evaluateReleaseEligibility } = require('../utils/depotCompliance');
const { generateCodecoMessage } = require('../utils/ediCodecoGenerator');

const depotUploads = path.join(__dirname, '../uploads/depot');
fs.mkdirSync(depotUploads, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, depotUploads),
    filename: (req, file, cb) => {
        const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
        cb(null, `depot-${unique}${path.extname(file.originalname)}`);
    }
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    return req.userRoles || (req.user?.role ? [req.user.role] : []);
}

router.use(verifyToken);

// List containers & active regulatory licenses
router.get(
    '/overview',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);

            const [containersRes, licensesRes] = await Promise.all([
                pool.query(
                    `SELECT c.*, t.tracking_code
                     FROM containers c
                     LEFT JOIN trips t ON c.current_trip_id = t.id AND t.tenant_id = c.tenant_id
                     WHERE c.tenant_id = $1
                     ORDER BY c.id DESC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT * FROM depot_licenses WHERE tenant_id = $1 ORDER BY expiry_date ASC`,
                    [tenantId]
                )
            ]);

            res.json({
                containers: stripRestrictedFinanceFields(containersRes.rows, actorRoles),
                licenses: licensesRes.rows
            });
        } catch (err) {
            res.status(500).json({ error: 'Server error loading depot overview.' });
        }
    }
);

// Gate-In Container with ISO 6346 check, principal terms & initial inspection
router.post(
    '/containers/gate-in',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const {
                container_number,
                container_type = '40FT',
                principal_name = '',
                principal_currency = 'USD',
                free_days = 7,
                daily_storage_rate = 0,
                yard_bay = '',
                condition_status = 'Sound',
                csc_valid_until = null,
                customs_hold = false,
                kebs_hold = false,
                hold_reason = '',
                truck_plate = '',
                trailer_plate = '',
                transporter_name = '',
                driver_name = '',
                driver_id_number = '',
                driver_phone = '',
                driver_license = '',
                shipper_name = '',
                client_name = '',
                seal_number = '',
                eir_reference = '',
                iicl_damage_codes = '',
                iicl_defect_notes = '',
                notes = ''
            } = req.body || {};

            const isoCheck = validateIso6346(container_number);
            if (!isoCheck.normalized) {
                return res.status(400).json({ error: 'Container number is required.' });
            }

            await client.query('BEGIN');

            const existingRes = await client.query(
                `SELECT * FROM containers WHERE tenant_id = $1 AND container_number = $2 FOR UPDATE`,
                [tenantId, isoCheck.normalized]
            );

            let container;
            const nextStatus = Boolean(customs_hold) || Boolean(kebs_hold) || condition_status === 'Damaged'
                ? 'Hold'
                : 'Gated-In';

            if (existingRes.rows.length > 0) {
                if (existingRes.rows[0].status !== 'Gated-Out') {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'Container is already in the yard.' });
                }

                const updated = await client.query(
                    `UPDATE containers SET
                        iso_check_valid = $1,
                        container_type = $2,
                        principal_name = $3,
                        principal_currency = $4,
                        free_days = $5,
                        daily_storage_rate = $6,
                        yard_bay = $7,
                        condition_status = $8,
                        csc_valid_until = $9,
                        cleaning_status = 'Pending',
                        cleaning_cert_ref = NULL,
                        cleaned_at = NULL,
                        kephis_cleared = FALSE,
                        customs_hold = $10,
                        kebs_hold = $11,
                        hold_reason = $12,
                        status = $13,
                        gated_in_at = CURRENT_TIMESTAMP,
                        gated_out_at = NULL,
                        current_trip_id = NULL
                     WHERE id = $14 AND tenant_id = $15
                     RETURNING *`,
                    [
                        isoCheck.valid,
                        container_type,
                        principal_name,
                        principal_currency,
                        Number(free_days),
                        Number(daily_storage_rate),
                        yard_bay,
                        condition_status,
                        csc_valid_until || null,
                        Boolean(customs_hold),
                        Boolean(kebs_hold),
                        hold_reason,
                        nextStatus,
                        existingRes.rows[0].id,
                        tenantId
                    ]
                );
                container = updated.rows[0];
            } else {
                const inserted = await client.query(
                    `INSERT INTO containers
                     (tenant_id, container_number, iso_check_valid, container_type, principal_name, principal_currency,
                      free_days, daily_storage_rate, yard_bay, status, condition_status, csc_valid_until,
                      cleaning_status, customs_hold, kebs_hold, hold_reason, gated_in_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'Pending', $13, $14, $15, CURRENT_TIMESTAMP)
                     RETURNING *`,
                    [
                        tenantId,
                        isoCheck.normalized,
                        isoCheck.valid,
                        container_type,
                        principal_name,
                        principal_currency,
                        Number(free_days),
                        Number(daily_storage_rate),
                        yard_bay,
                        nextStatus,
                        condition_status,
                        csc_valid_until || null,
                        Boolean(customs_hold),
                        Boolean(kebs_hold),
                        hold_reason
                    ]
                );
                container = inserted.rows[0];
            }

            const normalizedTruckPlate = typeof truck_plate === 'string' ? truck_plate.trim().toUpperCase() : '';
            const eirReference = (typeof eir_reference === 'string' ? eir_reference.trim() : '')
                || `EIR-${container.id}-${Date.now().toString().slice(-6)}`;
            const inspectionNotes = [notes, iicl_defect_notes && `IICL defects: ${iicl_defect_notes}`]
                .filter(Boolean)
                .join('\n');

            await client.query(
                `INSERT INTO container_inspections
                 (tenant_id, container_id, inspection_stage, iicl_damage_codes, condition_status, inspector_id, notes)
                 VALUES ($1, $2, 'GATE_IN', $3, $4, $5, $6)`,
                [tenantId, container.id, iicl_damage_codes, condition_status, req.user.id, inspectionNotes]
            );

            await client.query(
                `INSERT INTO container_movements
                 (tenant_id, container_id, movement_type, truck_plate, seal_number, eir_reference, notes, recorded_by, movement_details)
                 VALUES ($1, $2, 'GATE_IN', $3, $4, $5, $6, $7, $8::jsonb)`,
                [
                    tenantId,
                    container.id,
                    normalizedTruckPlate,
                    seal_number,
                    eirReference,
                    notes,
                    req.user.id,
                    JSON.stringify({
                        trailer_plate,
                        transporter_name,
                        driver_name,
                        driver_id_number,
                        driver_phone,
                        driver_license,
                        shipper_name,
                        client_name,
                        iicl_damage_codes,
                        iicl_defect_notes,
                        condition_status,
                        origin: 'D2-Transport Depot (Athi River)',
                        destination: 'Depot Yard'
                    })
                ]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user.id,
                actorRoles,
                action: 'DEPOT_CONTAINER_GATE_IN',
                entityType: 'containers',
                entityId: container.id,
                reason: notes || `Gate-In ${container.container_number}`,
                payload: {
                    container_number: container.container_number,
                    eir_reference: eirReference,
                    status: container.status,
                    iso_check_valid: isoCheck.valid
                }
            });

            await client.query('COMMIT');
            const eirReceipt = {
                eir_reference: eirReference,
                movement_type: 'GATE_IN',
                tracking_code: `YARD-${container.id}`,
                issued_at: new Date().toISOString(),
                container,
                truck_plate: normalizedTruckPlate,
                seal_number: seal_number || 'N/A',
                origin: 'D2-Transport Depot (Athi River)',
                destination: 'Depot Yard',
                cargo_description: `${container.container_type} Container`,
                iicl_damage_codes,
                iicl_defect_notes,
                inspection_notes: notes,
                driver: {
                    name: driver_name,
                    national_id: driver_id_number,
                    phone_number: driver_phone,
                    license_number: driver_license
                },
                transporter: {
                    company_name: transporter_name,
                    truck_plate: normalizedTruckPlate,
                    trailer_plate
                },
                client_shipper: {
                    principal_or_line: principal_name,
                    shipper_name,
                    consignee_or_client: client_name,
                    billing_currency: principal_currency
                }
            };

            res.status(201).json({
                message: `Gate-In recorded for ${container.container_number}${!isoCheck.valid ? ' (Warning: ISO check digit flagged)' : ''}.`,
                container,
                eir_receipt: eirReceipt
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Server error during container gate-in.' });
        } finally {
            client.release();
        }
    }
);

// Log Cleaning, Decontamination (NEMA wash-bay / waste) & KEPHIS/Customs/IICL Clearance
router.patch(
    '/containers/:id/compliance',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { id } = req.params;
            const {
                cleaning_status,
                cleaning_cert_ref = '',
                kephis_cleared = null,
                kebs_hold = null,
                customs_hold = null,
                condition_status = null,
                hold_reason = null,
                wash_bay_used = false,
                effluent_treated = true,
                waste_manifest_ref = '',
                notes = ''
            } = req.body || {};

            if (cleaning_status != null && !['Pending', 'Swept_Clean', 'Washed_Sanitized', 'Fumigated'].includes(cleaning_status)) {
                return res.status(400).json({ error: 'Invalid cleaning status.' });
            }

            await client.query('BEGIN');

            const updatedRes = await client.query(
                `UPDATE containers
                 SET cleaning_status = COALESCE($1, cleaning_status),
                     cleaning_cert_ref = COALESCE(NULLIF($2, ''), cleaning_cert_ref),
                     cleaned_at = CASE WHEN $1 IS NOT NULL AND $1 <> 'Pending' THEN CURRENT_TIMESTAMP ELSE cleaned_at END,
                     kephis_cleared = COALESCE($3, kephis_cleared),
                     kebs_hold = COALESCE($4, kebs_hold),
                     customs_hold = COALESCE($5, customs_hold),
                     condition_status = COALESCE($6, condition_status),
                     hold_reason = COALESCE($7, hold_reason),
                     status = CASE
                         WHEN status = 'Gated-Out' THEN status
                         WHEN COALESCE($4, kebs_hold) = TRUE OR COALESCE($5, customs_hold) = TRUE OR COALESCE($6, condition_status) = 'Damaged' THEN 'Hold'
                         WHEN COALESCE($1, cleaning_status) IN ('Swept_Clean', 'Washed_Sanitized', 'Fumigated') THEN 'Available'
                         ELSE 'Gated-In'
                     END
                 WHERE id = $8 AND tenant_id = $9
                 RETURNING *`,
                [
                    cleaning_status, cleaning_cert_ref, kephis_cleared,
                    kebs_hold, customs_hold, condition_status, hold_reason, id, tenantId
                ]
            );

            if (updatedRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Container not found.' });
            }

            await client.query(
                `INSERT INTO container_inspections
                 (tenant_id, container_id, inspection_stage, wash_bay_used, effluent_treated, waste_manifest_ref, inspector_id, notes)
                 VALUES ($1, $2, 'POST_CLEAN', $3, $4, $5, $6, $7)`,
                [tenantId, id, Boolean(wash_bay_used), Boolean(effluent_treated), waste_manifest_ref, req.user.id, notes]
            );

            await client.query(
                `INSERT INTO container_movements
                 (tenant_id, container_id, movement_type, eir_reference, notes, recorded_by)
                 VALUES ($1, $2, 'CLEANING_UPDATE', $3, $4, $5)`,
                [tenantId, id, cleaning_cert_ref, `Status: ${cleaning_status}, KEPHIS: ${kephis_cleared ? 'Cleared' : 'Pending'}. ${notes}`, req.user.id]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user.id,
                actorRoles,
                action: 'DEPOT_CONTAINER_COMPLIANCE_UPDATED',
                entityType: 'containers',
                entityId: id,
                reason: hold_reason || notes || 'Updated container compliance & hygiene status',
                payload: {
                    container_number: updatedRes.rows[0].container_number,
                    status: updatedRes.rows[0].status,
                    cleaning_status: updatedRes.rows[0].cleaning_status,
                    kephis_cleared: updatedRes.rows[0].kephis_cleared
                }
            });

            await client.query('COMMIT');
            res.json({ message: 'Container compliance & hygiene status updated.', container: updatedRes.rows[0] });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Server error updating container compliance.' });
        } finally {
            client.release();
        }
    }
);

// Gate-Out Container after enforcing regulatory & structural release checks
router.patch(
    '/containers/:id/gate-out',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { id } = req.params;
            const {
                truck_plate = '',
                trailer_plate = '',
                seal_number = '',
                eir_reference = '',
                transporter_name = '',
                driver_name = '',
                driver_id_number = '',
                driver_phone = '',
                driver_license = '',
                shipper_name = '',
                client_name = '',
                destination = 'Corridor / Port',
                condition_status = 'Sound',
                iicl_damage_codes = '',
                iicl_defect_notes = '',
                require_sanitized = false,
                require_kephis = false,
                notes = '',
                trip_id = null
            } = req.body || {};

            const gateOutFields = {
                truck_plate,
                trailer_plate,
                seal_number,
                eir_reference,
                transporter_name,
                driver_name,
                driver_id_number,
                driver_phone,
                driver_license,
                shipper_name,
                client_name,
                destination,
                iicl_damage_codes,
                iicl_defect_notes,
                notes
            };
            if (Object.values(gateOutFields).some((value) => typeof value !== 'string')) {
                return res.status(400).json({ error: 'Gate-out details must be text values.' });
            }
            const truckPlate = typeof truck_plate === 'string' ? truck_plate.trim().toUpperCase() : '';
            const eirReference = typeof eir_reference === 'string' && eir_reference.trim()
                ? eir_reference.trim()
                : `EIR-OUT-${id}-${Date.now().toString().slice(-6)}`;
            if (!/^[1-9]\d*$/.test(String(id)) || !truckPlate || truckPlate.length > 25 ||
                eirReference.length > 80 || seal_number.length > 60 || iicl_damage_codes.length > 200) {
                return res.status(400).json({ error: 'A valid container id and truck plate are required for gate-out.' });
            }
            if (!['Sound', 'Damaged'].includes(condition_status)) {
                return res.status(400).json({ error: 'Gate-out condition must be Sound or Damaged.' });
            }
            const gateOutNotes = notes.trim();
            const defects = iicl_defect_notes.trim();
            const damageCodes = iicl_damage_codes.trim();
            const tripId = trip_id == null || trip_id === '' ? null : Number(trip_id);
            if ([gateOutNotes, defects, damageCodes, destination, trailer_plate, transporter_name, driver_name,
                driver_id_number, driver_phone, driver_license, shipper_name, client_name]
                .some((value) => value.length > 2000)) {
                return res.status(400).json({ error: 'Gate-out details must be 2,000 characters or fewer.' });
            }
            if (!driver_name.trim() || !transporter_name.trim() || !destination.trim()) {
                return res.status(400).json({ error: 'Driver name, transporter, and destination are required for gate-out.' });
            }
            if (tripId !== null && (!Number.isSafeInteger(tripId) || tripId < 1)) {
                return res.status(400).json({ error: 'Trip id must be a positive integer.' });
            }
            if (condition_status === 'Damaged' && !damageCodes && !defects && !gateOutNotes) {
                return res.status(400).json({ error: 'Record a damage code or inspection note before placing the container on hold.' });
            }

            await client.query('BEGIN');
            const existingRes = await client.query(
                `SELECT * FROM containers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
                [id, tenantId]
            );
            if (existingRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Container not found.' });
            }

            if (existingRes.rows[0].status === 'Gated-Out') {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Container has already gated out.' });
            }

            if (condition_status === 'Damaged') {
                const inspectionNotes = [gateOutNotes, defects && `IICL defects: ${defects}`]
                    .filter(Boolean)
                    .join('\n');
                await client.query(
                    `INSERT INTO container_inspections
                     (tenant_id, container_id, inspection_stage, iicl_damage_codes, condition_status, inspector_id, notes)
                     VALUES ($1, $2, 'GATE_OUT', $3, 'Damaged', $4, $5)`,
                    [tenantId, id, damageCodes, req.user.id, inspectionNotes]
                );
                await client.query(
                    `UPDATE containers SET condition_status = 'Damaged', status = 'Hold' WHERE id = $1 AND tenant_id = $2`,
                    [id, tenantId]
                );
                await writeAuditLog(client, {
                    tenantId,
                    actorId: req.user.id,
                    actorRoles,
                    action: 'DEPOT_CONTAINER_GATE_OUT_BLOCKED_DAMAGE',
                    entityType: 'containers',
                    entityId: id,
                    reason: inspectionNotes,
                    payload: { iicl_damage_codes: damageCodes }
                });
                await client.query('COMMIT');
                return res.status(409).json({
                    error: 'Gate-Out blocked: damage found during the exit inspection. Container placed on hold.',
                    blockers: ['IICL damage must be reviewed and cleared before release.']
                });
            }

            if (!['Available', 'Allocated'].includes(existingRes.rows[0].status)) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    error: 'Gate-Out requires a container marked Available or Allocated.',
                    blockers: [`Current status is ${existingRes.rows[0].status}.`]
                });
            }

            if (tripId !== null) {
                const tripRes = await client.query(
                    'SELECT id FROM trips WHERE id = $1 AND tenant_id = $2',
                    [tripId, tenantId]
                );
                if (tripRes.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ error: 'Trip not found.' });
                }
            }

            const check = evaluateReleaseEligibility(existingRes.rows[0], {
                requireSanitized: require_sanitized === true || require_sanitized === 'true',
                requireKephis: require_kephis === true || require_kephis === 'true'
            });

            if (!check.allowed) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: 'Gate-Out blocked by compliance checks.',
                    blockers: check.blockers
                });
            }

            const updatedRes = await client.query(
                `UPDATE containers
                 SET status = 'Gated-Out',
                     condition_status = $1,
                     current_trip_id = COALESCE($2, current_trip_id),
                     gated_out_at = CURRENT_TIMESTAMP
                 WHERE id = $3 AND tenant_id = $4
                 RETURNING *`,
                [condition_status, tripId, id, tenantId]
            );

            const inspectionNotes = [gateOutNotes, defects && `IICL defects: ${defects}`]
                .filter(Boolean)
                .join('\n');
            await client.query(
                `INSERT INTO container_inspections
                 (tenant_id, container_id, inspection_stage, iicl_damage_codes, condition_status, inspector_id, notes)
                 VALUES ($1, $2, 'GATE_OUT', $3, $4, $5, $6)`,
                [tenantId, id, damageCodes, condition_status, req.user.id, inspectionNotes]
            );

            const movementDetails = {
                trailer_plate,
                transporter_name,
                driver_name,
                driver_id_number,
                driver_phone,
                driver_license,
                shipper_name,
                client_name,
                iicl_damage_codes: damageCodes,
                iicl_defect_notes: defects,
                condition_status,
                origin: 'D2-Transport Depot (Athi River)',
                destination,
                cargo_description: `${existingRes.rows[0].container_type} Container`
            };
            await client.query(
                `INSERT INTO container_movements
                 (tenant_id, container_id, movement_type, truck_plate, seal_number, eir_reference, notes, recorded_by, movement_details)
                 VALUES ($1, $2, 'GATE_OUT', $3, $4, $5, $6, $7, $8::jsonb)`,
                [tenantId, id, truckPlate, seal_number, eirReference, inspectionNotes, req.user.id, JSON.stringify(movementDetails)]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user.id,
                actorRoles,
                action: 'DEPOT_CONTAINER_GATE_OUT',
                entityType: 'containers',
                entityId: id,
                reason: `Gate-Out ${updatedRes.rows[0].container_number} to ${destination}`,
                payload: {
                    container_number: updatedRes.rows[0].container_number,
                    eir_reference: eirReference,
                    truck_plate: truckPlate,
                    trip_id: tripId
                }
            });

            await client.query('COMMIT');
            const eirReceipt = {
                eir_reference: eirReference,
                movement_type: 'GATE_OUT',
                tracking_code: updatedRes.rows[0].current_trip_id
                    ? `TRIP-${updatedRes.rows[0].current_trip_id}`
                    : `YARD-${updatedRes.rows[0].id}`,
                issued_at: new Date().toISOString(),
                container: updatedRes.rows[0],
                truck_plate: truckPlate,
                seal_number: seal_number || 'N/A',
                origin: movementDetails.origin,
                destination,
                cargo_description: movementDetails.cargo_description,
                iicl_damage_codes: damageCodes,
                iicl_defect_notes: defects,
                inspection_notes: gateOutNotes,
                driver: {
                    name: driver_name,
                    national_id: driver_id_number,
                    phone_number: driver_phone,
                    license_number: driver_license
                },
                transporter: {
                    company_name: transporter_name || 'D2-Transport (K) Ltd',
                    truck_plate: truckPlate,
                    trailer_plate
                },
                client_shipper: {
                    principal_or_line: updatedRes.rows[0].principal_name,
                    shipper_name,
                    consignee_or_client: client_name,
                    billing_currency: updatedRes.rows[0].principal_currency
                }
            };
            res.status(201).json({
                message: `Container ${updatedRes.rows[0].container_number} gated out cleanly.`,
                container: updatedRes.rows[0],
                eir_receipt: eirReceipt
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Server error during container gate-out.' });
        } finally {
            client.release();
        }
    }
);

// Register statutory depot license (NEMA, KEPHIS, KRA, County, KEBS)
router.post(
    '/licenses',
    requireAnyDomainRole('Admin', 'FleetManager'),
    upload.single('license_doc'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { authority, license_name, license_number, issued_date, expiry_date } = req.body || {};
            const documentUrl = req.file ? `/uploads/depot/${req.file.filename}` : null;

            const inserted = await pool.query(
                `INSERT INTO depot_licenses
                 (tenant_id, authority, license_name, license_number, issued_date, expiry_date, document_url)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING *`,
                [tenantId, authority, license_name, license_number, issued_date || null, expiry_date, documentUrl]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user.id,
                actorRoles,
                action: 'DEPOT_LICENSE_REGISTERED',
                entityType: 'depot_licenses',
                entityId: inserted.rows[0].id,
                reason: `Registered ${authority} license ${license_number}`,
                payload: { authority, license_name, license_number, expiry_date }
            });

            res.status(201).json({ message: 'Depot regulatory license saved.', license: inserted.rows[0] });
        } catch (err) {
            res.status(500).json({ error: 'Server error saving depot license.' });
        }
    }
);

router.get(
    '/containers/:id/edi/:movementType',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const { id, movementType } = req.params;
            const containerRes = await pool.query(
                `SELECT * FROM containers WHERE id = $1 AND tenant_id = $2`,
                [id, tenantId]
            );
            if (containerRes.rows.length === 0) {
                return res.status(404).json({ error: 'Container not found.' });
            }

            const movRes = await pool.query(
                `SELECT * FROM container_movements WHERE container_id = $1 AND tenant_id = $2 ORDER BY id DESC LIMIT 1`,
                [id, tenantId]
            );
            const latestMov = movRes.rows[0] || {};

            const ediPayload = generateCodecoMessage({
                movementType: movementType.toUpperCase(),
                container: containerRes.rows[0],
                truckPlate: latestMov.truck_plate || '',
                sealNumber: latestMov.seal_number || '',
                eirReference: latestMov.eir_reference || ''
            });

            res.json({
                container_number: containerRes.rows[0].container_number,
                standard: 'UN/EDIFACT CODECO D95B',
                edi_payload: ediPayload
            });
        } catch (err) {
            res.status(500).json({ error: 'Failed to generate UN/EDIFACT CODECO payload.' });
        }
    }
);

router.get(
    '/principal/portfolio',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Auditor', 'Client', 'Middleman'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const principalFilter = (req.query.principal || '').trim();
            const currencyFilter = (req.query.currency || '').trim().toUpperCase();
            const statusFilter = (req.query.status || '').trim();
            const dateFrom = (req.query.date_from || '').trim();
            const dateTo = (req.query.date_to || '').trim();
            const conditions = ['c.tenant_id = $1'];
            const params = [tenantId];

            if (principalFilter) {
                params.push(`%${principalFilter}%`);
                conditions.push(`c.principal_name ILIKE $${params.length}`);
            }
            if (currencyFilter && currencyFilter !== 'ALL') {
                params.push(currencyFilter);
                conditions.push(`UPPER(COALESCE(c.principal_currency, 'USD')) = $${params.length}`);
            }
            if (statusFilter && statusFilter !== 'ALL') {
                params.push(statusFilter);
                conditions.push(`c.status = $${params.length}`);
            }
            if (dateFrom) {
                params.push(dateFrom);
                conditions.push(`c.gated_in_at::date >= $${params.length}::date`);
            }
            if (dateTo) {
                params.push(dateTo);
                conditions.push(`c.gated_in_at::date <= $${params.length}::date`);
            }

            const whereClause = `WHERE ${conditions.join(' AND ')}`;
            const result = await pool.query(
                `SELECT
                    c.id,
                    c.container_number,
                    c.iso_check_valid,
                    c.container_type,
                    c.principal_name,
                    c.principal_currency,
                    c.free_days,
                    c.daily_storage_rate,
                    c.yard_bay,
                    c.status,
                    c.condition_status,
                    c.cleaning_status,
                    c.cleaning_cert_ref,
                    c.kephis_cleared,
                    c.customs_hold,
                    c.kebs_hold,
                    c.gated_in_at,
                    c.gated_out_at,
                    GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(c.gated_out_at, CURRENT_TIMESTAMP) - c.gated_in_at)) / 86400))::int AS dwell_days
                 FROM containers c
                 ${whereClause}
                 ORDER BY c.gated_in_at DESC NULLS LAST`,
                params
            );

            const enriched = result.rows.map((row) => {
                const dwellDays = Number(row.dwell_days || 0);
                const freeDays = Number(row.free_days || 0);
                const dailyRate = Number(row.daily_storage_rate || 0);
                const billableDays = Math.max(0, dwellDays - freeDays);
                const accruedStorage = Number((billableDays * dailyRate).toFixed(2));

                return {
                    ...row,
                    dwell_days: dwellDays,
                    billable_days: billableDays,
                    accrued_storage: accruedStorage
                };
            });

            res.json({ containers: stripRestrictedFinanceFields(enriched, actorRoles) });
        } catch (err) {
            res.status(500).json({ error: 'Server error loading principal portfolio.' });
        }
    }
);

// Batch UN/EDIFACT CODECO export for containers matching a principal.
router.get(
    '/principal/batch-codeco',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Auditor'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const principalFilter = (req.query.principal || '').trim();
            const params = [tenantId];
            let whereClause = 'WHERE c.tenant_id = $1';
            if (principalFilter) {
                params.push(`%${principalFilter}%`);
                whereClause += ' AND c.principal_name ILIKE $2';
            }

            const result = await pool.query(
                `SELECT c.* FROM containers c ${whereClause} ORDER BY c.gated_in_at DESC NULLS LAST`,
                params
            );

            const now = new Date();
            const yymmdd = now.toISOString().slice(2, 10).replace(/-/g, '');
            const hhmm = now.toISOString().slice(11, 16).replace(':', '');
            const interchangeRef = `BATCH${Date.now().toString().slice(-6)}`;
            const principal = (principalFilter || 'PRINCIPAL').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'LINE';
            const header = [`UNB+UNOA:2+D2TRANSPORT+${principal}+${yymmdd}:${hhmm}+${interchangeRef}'`];
            const messages = result.rows.map((container, index) => {
                const messageRef = `${index + 1}`.padStart(4, '0');
                const isGatedOut = container.status === 'Gated-Out';
                const isoSize = container.container_type === '40HC'
                    ? '45G1'
                    : container.container_type === '40GP'
                        ? '42G1'
                        : container.container_type === '20RF'
                            ? '22R1'
                            : '22G1';

                return [
                    `UNH+${messageRef}+CODECO:D:95B:UN'`,
                    `BGM+${isGatedOut ? '36' : '34'}+${container.container_number}-${messageRef}+9'`,
                    `NAD+CA+${(container.principal_name || 'UNKNOWN').toUpperCase().replace(/[^A-Z0-9 ]/g, '')}:172:20'`,
                    `EQD+CN+${container.container_number}+${isoSize}:102:5++${isGatedOut ? '3' : '2'}+4'`,
                    `DTM+7:${yymmdd}${hhmm}:203'`,
                    `LOC+165+KEATH:139:6+D2DEPOT'`,
                    `UNT+6+${messageRef}'`
                ].join('\n');
            });

            res.json({
                count: result.rows.length,
                interchange_ref: interchangeRef,
                edi_payload: [...header, ...messages, `UNZ+${messages.length}+${interchangeRef}'`].join('\n')
            });
        } catch (err) {
            res.status(500).json({ error: 'Server error generating batch CODECO EDI.' });
        }
    }
);

// One-Click Bridge: Gate-Out Container & Dispatch onto a Compliant D2-Transport Truck
router.post(
    '/containers/:id/dispatch-trip',
    requireAnyDomainRole('Admin', 'Dispatcher', 'FleetManager'),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { id } = req.params;
            const {
                truck_id,
                driver_id,
                origin = 'D2-Transport Depot (Athi River)',
                destination = 'Mombasa Port / CFS',
                cargo_description = 'Containerized Freight',
                seal_number = '',
                eir_reference = `EIR-${Date.now().toString().slice(-6)}`,
                require_sanitized = false,
                require_kephis = false,
                notes = ''
            } = req.body || {};

            await client.query('BEGIN');
            const containerRes = await client.query(
                `SELECT * FROM containers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
                [id, tenantId]
            );
            if (containerRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Container not found.' });
            }
            const container = containerRes.rows[0];

            if (!['Available', 'Allocated'].includes(container.status)) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    error: 'Dispatch requires a container marked Available or Allocated.',
                    blockers: [`Current status is ${container.status}.`]
                });
            }

            // 1. Enforce Container Compliance Gates
            const check = evaluateReleaseEligibility(container, {
                requireSanitized: require_sanitized === true || require_sanitized === 'true',
                requireKephis: require_kephis === true || require_kephis === 'true'
            });
            if (!check.allowed) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: 'Dispatch blocked by container compliance checks.',
                    blockers: check.blockers
                });
            }

            // 2. Verify Truck & 3-Year Compliance Vault Status
            const truckRes = await client.query(
                `SELECT * FROM trucks WHERE id = $1 AND tenant_id = $2`,
                [truck_id, tenantId]
            );
            if (truckRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Selected truck not found.' });
            }
            const truck = truckRes.rows[0];

            const expiredDocsRes = await client.query(
                `SELECT doc_type, expiry_date FROM truck_compliance_docs
                 WHERE truck_id = $1 AND expiry_date < CURRENT_DATE`,
                [truck_id]
            );
            if (expiredDocsRes.rows.length > 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: `Truck ${truck.plate_number} is blocked by expired compliance documents.`,
                    blockers: expiredDocsRes.rows.map((d) => `Expired ${d.doc_type} (${new Date(d.expiry_date).toLocaleDateString()})`)
                });
            }

            // 3. Create Corridor Trip linked to this Container
            const trackingCode = `D2-${Date.now().toString().slice(-6)}`;
            const tripRes = await client.query(
                `INSERT INTO trips
                 (tenant_id, tracking_code, truck_id, driver_id, origin, destination, cargo_description, status)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'In Transit')
                 RETURNING *`,
                [
                    tenantId,
                    trackingCode,
                    truck_id,
                    driver_id || null,
                    origin,
                    destination,
                    `${container.container_number} (${container.container_type}) | Seal: ${seal_number || 'N/A'} | ${cargo_description}`
                ]
            );
            const trip = tripRes.rows[0];

            // 4. Gate-Out Container & Link Trip
            const updatedContainerRes = await client.query(
                `UPDATE containers
                 SET status = 'Gated-Out',
                     current_trip_id = $1,
                     gated_out_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND tenant_id = $3
                 RETURNING *`,
                [trip.id, id, tenantId]
            );

            const driverRes = driver_id
                ? await client.query(
                      `SELECT id, name, national_id, phone_number, license_number, license_expiry
                       FROM users
                       WHERE id = $1 AND tenant_id = $2`,
                      [driver_id, tenantId]
                  )
                : { rows: [] };
            const driver = driverRes.rows[0] || {};
            const dispatchNotes = `Dispatched on Trip ${trackingCode}.${notes ? ` ${notes}` : ''}`;
            await client.query(
                `INSERT INTO container_inspections
                 (tenant_id, container_id, inspection_stage, condition_status, inspector_id, notes)
                 VALUES ($1, $2, 'GATE_OUT', 'Sound', $3, $4)`,
                [tenantId, id, req.user.id, dispatchNotes]
            );

            // 5. Record Gate-Out Movement Audit Trail
            await client.query(
                `INSERT INTO container_movements
                 (tenant_id, container_id, movement_type, truck_plate, seal_number, eir_reference, notes, recorded_by, movement_details)
                 VALUES ($1, $2, 'GATE_OUT', $3, $4, $5, $6, $7, $8::jsonb)`,
                [
                    tenantId,
                    id,
                    truck.plate_number,
                    seal_number,
                    eir_reference,
                    dispatchNotes,
                    req.user.id,
                    JSON.stringify({
                        driver_name: driver.name || '',
                        driver_id_number: driver.national_id || '',
                        driver_phone: driver.phone_number || '',
                        driver_license: driver.license_number || '',
                        origin,
                        destination,
                        cargo_description,
                        condition_status: 'Sound',
                        iicl_damage_codes: '',
                        iicl_defect_notes: notes
                    })
                ]
            );

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user.id,
                actorRoles,
                action: 'DEPOT_CONTAINER_DISPATCHED_TO_TRIP',
                entityType: 'containers',
                entityId: id,
                reason: dispatchNotes,
                payload: {
                    container_number: container.container_number,
                    trip_id: trip.id,
                    tracking_code: trackingCode,
                    truck_id,
                    driver_id: driver_id || null
                }
            });

            await client.query('COMMIT');

            const eirReceipt = {
                eir_reference,
                movement_type: 'GATE_OUT',
                tracking_code: trackingCode,
                issued_at: new Date().toISOString(),
                container: updatedContainerRes.rows[0],
                truck_plate: truck.plate_number,
                driver,
                transporter: { truck_plate: truck.plate_number, trailer_plate: truck.trailer_plate || '' },
                seal_number: seal_number || 'N/A',
                origin,
                destination,
                cargo_description,
                iicl_damage_codes: '',
                iicl_defect_notes: notes,
                inspection_notes: dispatchNotes,
                client_shipper: {
                    principal_or_line: container.principal_name,
                    shipper_name: '',
                    consignee_or_client: '',
                    billing_currency: container.principal_currency
                }
            };

            res.status(201).json({
                message: `Container ${container.container_number} gated out and dispatched on ${truck.plate_number} (${trackingCode}).`,
                eir_receipt: eirReceipt
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(500).json({ error: 'Server error dispatching container onto transport trip.' });
        } finally {
            client.release();
        }
    }
);

module.exports = router;