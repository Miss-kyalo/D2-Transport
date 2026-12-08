const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const upload = require('../middleware/uploadMiddleware');
const multer = require('multer');
const { createTruckTemplate, readTruckWorkbook } = require('../utils/truckWorkbook');
const { verifyToken } = require('../middleware/authMiddleware');
const {
    requireAnyDomainRole,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const workbookUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 }
}).single('workbook');

const fleetReaders = requireAnyDomainRole('Admin', 'Boss', 'FleetManager', 'Dispatcher', 'Auditor');
const fleetWriters = requireAnyDomainRole('Admin', 'FleetManager');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.use(verifyToken);

router.get('/', fleetReaders, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT * FROM trucks WHERE tenant_id = $1 ORDER BY id DESC`,
            [tenantId]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('Failed to fetch trucks:', err);
        res.status(500).json({ error: 'Server error fetching trucks.', details: err.message });
    }
});

router.post('/', fleetWriters, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        const { plate_number, model, capacity_tons } = req.body || {};
        const capacity = Number(capacity_tons);
        if (!plate_number || !model || !(capacity > 0)) {
            return res.status(400).json({ error: 'All truck fields are required.' });
        }

        const normalizedPlate = plate_number.trim().toUpperCase();
        const trimmedModel = model.trim();

        const result = await pool.query(
            `INSERT INTO trucks (tenant_id, plate_number, model, capacity_tons, status)
             VALUES ($1, $2, $3, $4, 'Available')
             RETURNING *`,
            [tenantId, normalizedPlate, trimmedModel, capacity]
        );

        await writeAuditLog(pool, {
            tenantId,
            actorId: req.user?.id || null,
            actorRoles,
            action: 'TRUCK_REGISTERED',
            entityType: 'trucks',
            entityId: result.rows[0].id,
            reason: `Added truck ${normalizedPlate}`,
            payload: { plate_number: normalizedPlate, model: trimmedModel, capacity_tons: capacity }
        });

        res.status(201).json({ message: 'Truck added successfully', truck: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Truck plate number already exists.' });
        }
        console.error('Failed to add truck:', err);
        res.status(500).json({ error: 'Server error adding truck.', details: err.message });
    }
});

router.get('/import/template', fleetReaders, async (_req, res) => {
    try {
        const workbook = await createTruckTemplate();
        res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.set('Content-Disposition', 'attachment; filename="truck-import-template.xlsx"');
        res.send(Buffer.from(workbook));
    } catch (err) {
        console.error('Failed to create truck import template:', err);
        res.status(500).json({ error: 'Failed to create truck import template.' });
    }
});

router.post(
    '/import',
    fleetWriters,
    (req, res, next) => {
        workbookUpload(req, res, (err) => {
            if (err) {
                return res.status(400).json({
                    error: err.code === 'LIMIT_FILE_SIZE'
                        ? 'Workbook must be 5 MB or smaller.'
                        : 'Invalid workbook upload.'
                });
            }
            next();
        });
    },
    async (req, res) => {
        if (!req.file || !req.file.originalname.toLowerCase().endsWith('.xlsx')) {
            return res.status(400).json({ error: 'Select an .xlsx workbook.' });
        }
        let parsed;
        try {
            parsed = await readTruckWorkbook(req.file.buffer);
        } catch (err) {
            console.error('Failed to read truck workbook:', err.message);
            return res.status(400).json({ error: 'Could not read the Excel workbook. Use the provided .xlsx template.' });
        }
        if (parsed.errors.length) {
            return res.status(400).json({
                error: 'Workbook validation failed; no trucks were imported.',
                errors: parsed.errors
            });
        }

        const tenantId = resolveTenant(req);
        const actorRoles = resolveRoles(req);
        let client;
        try {
            client = await pool.connect();
            await client.query('BEGIN');
            await client.query('LOCK TABLE trucks IN SHARE ROW EXCLUSIVE MODE');

            const existing = await client.query(
                `SELECT UPPER(TRIM(plate_number)) AS plate
                 FROM trucks
                 WHERE tenant_id = $1 AND UPPER(TRIM(plate_number)) = ANY($2::text[])`,
                [tenantId, parsed.trucks.map((truck) => truck.plate_number.toUpperCase())]
            );
            const plates = new Set(existing.rows.map((row) => row.plate));
            const errors = parsed.trucks
                .filter((truck) => plates.has(truck.plate_number.toUpperCase()))
                .map((truck) => `Row ${truck.row}: plate number ${truck.plate_number} already exists.`);

            if (errors.length) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    error: 'Workbook contains existing trucks; no trucks were imported.',
                    errors
                });
            }

            for (const truck of parsed.trucks) {
                await client.query(
                    `INSERT INTO trucks (tenant_id, plate_number, model, capacity_tons, status)
                     VALUES ($1, $2, $3, $4, 'Available')`,
                    [tenantId, truck.plate_number.trim().toUpperCase(), truck.model, truck.capacity_tons]
                );
            }

            await writeAuditLog(client, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'TRUCKS_BULK_IMPORTED',
                entityType: 'trucks',
                entityId: `batch-${parsed.trucks.length}`,
                reason: `Imported ${parsed.trucks.length} trucks from workbook`,
                payload: {
                    count: parsed.trucks.length,
                    plates: parsed.trucks.map((t) => t.plate_number.trim().toUpperCase())
                }
            });

            await client.query('COMMIT');
            res.status(201).json({
                message: `${parsed.trucks.length} trucks imported successfully.`,
                count: parsed.trucks.length
            });
        } catch (err) {
            if (client) await client.query('ROLLBACK').catch(() => {});
            console.error('Failed to import trucks:', err);
            res.status(500).json({ error: 'Failed to import trucks; no trucks were imported.' });
        } finally {
            if (client) client.release();
        }
    }
);

router.get('/compliance/overview', fleetReaders, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const result = await pool.query(
            `SELECT t.id, t.plate_number, t.model, t.capacity_tons, t.status,
                    COALESCE(
                        jsonb_agg(
                            jsonb_build_object(
                                'id', d.id,
                                'doc_type', d.doc_type,
                                'certificate_number', d.certificate_number,
                                'issue_date', d.issue_date,
                                'expiry_date', d.expiry_date,
                                'cloud_file_url', d.cloud_file_url,
                                'is_active', d.is_active,
                                'compliance_status',
                                    CASE
                                        WHEN d.is_active IS NOT TRUE THEN 'SUPERSEDED'
                                        WHEN d.expiry_date < CURRENT_DATE THEN 'EXPIRED'
                                        WHEN d.expiry_date <= CURRENT_DATE + INTERVAL '30 days' THEN 'DUE_SOON'
                                        ELSE 'CURRENT'
                                    END
                            ) ORDER BY d.expiry_date ASC, d.id DESC
                        ) FILTER (WHERE d.id IS NOT NULL),
                        '[]'::jsonb
                    ) AS documents
             FROM trucks t
             LEFT JOIN truck_compliance_docs d
               ON d.truck_id = t.id AND d.tenant_id = t.tenant_id
             WHERE t.tenant_id = $1
             GROUP BY t.id
             ORDER BY t.plate_number ASC`,
            [tenantId]
        );
        return res.json({ trucks: result.rows });
    } catch (error) {
        console.error('Failed to load fleet compliance overview:', error);
        return res.status(500).json({ error: 'Failed to load fleet compliance overview.' });
    }
});

router.get('/:truckId/compliance', fleetReaders, async (req, res) => {
    try {
        const tenantId = resolveTenant(req);
        const { truckId } = req.params;
        const result = await pool.query(
            `SELECT *,
                    CASE
                        WHEN is_active IS NOT TRUE THEN 'SUPERSEDED'
                        WHEN expiry_date < CURRENT_DATE THEN 'EXPIRED'
                        WHEN expiry_date <= CURRENT_DATE + INTERVAL '30 days' THEN 'DUE_SOON'
                        ELSE 'CURRENT'
                    END AS compliance_status
             FROM truck_compliance_docs
             WHERE truck_id = $1 AND tenant_id = $2
             ORDER BY is_active DESC, expiry_date ASC, id DESC`,
            [truckId, tenantId]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('Failed to fetch truck compliance records:', err);
        res.status(500).json({ error: 'Server error fetching compliance records.' });
    }
});

router.post(
    '/:truckId/compliance',
    fleetWriters,
    upload.single('document_file'),
    async (req, res) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { truckId } = req.params;
            const { doc_type, certificate_number, issue_date, expiry_date } = req.body || {};

            if (!req.file) {
                return res.status(400).json({ error: 'Compliance document file upload is required.' });
            }

            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                const truckCheck = await client.query(
                    `SELECT id, plate_number FROM trucks WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
                    [truckId, tenantId]
                );
                if (!truckCheck.rows.length) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ error: 'Truck not found in this tenant.' });
                }

                await client.query(
                    `UPDATE truck_compliance_docs
                     SET is_active = FALSE
                     WHERE truck_id = $1 AND tenant_id = $2 AND doc_type = $3`,
                    [truckId, tenantId, doc_type]
                );

                const fileUrl = `/uploads/${req.file.filename}`;
                const insertRes = await client.query(
                    `INSERT INTO truck_compliance_docs
                     (tenant_id, truck_id, doc_type, certificate_number, issue_date, expiry_date, cloud_file_url, is_active)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
                     RETURNING *`,
                    [
                        tenantId,
                        truckId,
                        doc_type,
                        certificate_number,
                        issue_date,
                        expiry_date,
                        fileUrl
                    ]
                );

                await writeAuditLog(client, {
                    tenantId,
                    actorId: req.user?.id || null,
                    actorRoles,
                    action: 'TRUCK_COMPLIANCE_DOC_UPLOADED',
                    entityType: 'truck_compliance_docs',
                    entityId: insertRes.rows[0].id,
                    reason: `Uploaded ${doc_type} (${certificate_number}) for ${truckCheck.rows[0].plate_number}`,
                    payload: {
                        truck_id: truckId,
                        plate_number: truckCheck.rows[0].plate_number,
                        doc_type,
                        certificate_number,
                        expiry_date
                    }
                });

                await client.query('COMMIT');
                res.status(201).json({
                    message: 'Compliance document uploaded with 3-year cloud retention.',
                    document: insertRes.rows[0]
                });
            } catch (txErr) {
                await client.query('ROLLBACK').catch(() => {});
                throw txErr;
            } finally {
                client.release();
            }
        } catch (err) {
            console.error('Failed to upload truck compliance document:', err);
            res.status(500).json({ error: 'Server error uploading compliance document.', details: err.message });
        }
    }
);

module.exports = router;