const express = require('express');
const path = require('path');
const pool = require('../config/db');
const { verifyToken } = require('../middleware/authMiddleware');

const router = express.Router();
const uploadRoot = path.resolve(__dirname, '../uploads');

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.use(verifyToken);

async function download(req, res, scope = 'root') {
    const folder = scope === 'root' ? '' : scope;
    const depot = scope === 'depot';
    const filename = req.params.filename;
    if (!filename || filename === '.' || filename === '..' || path.basename(filename) !== filename || filename.includes('\\')) {
        return res.status(404).json({ error: 'Document not found.' });
    }

    const resolvedFile = path.resolve(uploadRoot, folder, filename);
    const baseDir = path.resolve(uploadRoot, folder);
    if (!resolvedFile.startsWith(`${baseDir}${path.sep}`)) {
        return res.status(404).json({ error: 'Document not found.' });
    }

    const tenantId = resolveTenant(req);
    const roles = resolveRoles(req);
    const hasRole = (...allowed) => roles.some((r) => allowed.includes(r));
    const url = `/uploads/${folder ? `${folder}/` : ''}${filename}`;

    try {
        let permitted;
        if (depot) {
            if (!hasRole('Admin', 'Boss', 'Dispatcher', 'FleetManager', 'Accounts_Receivable', 'Auditor')) {
                return res.status(404).json({ error: 'Document not found.' });
            }
            permitted = await pool.query(
                'SELECT 1 FROM depot_licenses WHERE document_url = $1 AND tenant_id = $2 LIMIT 1',
                [url, tenantId]
            );
        } else {
            permitted = await pool.query(
                `SELECT 1 WHERE
                    EXISTS (
                        SELECT 1 FROM employee_documents
                        WHERE file_url = $1 AND tenant_id = $2 AND ($3::boolean OR user_id = $4)
                    )
                    OR ($5::boolean AND EXISTS (
                        SELECT 1 FROM truck_compliance_docs
                        WHERE cloud_file_url = $1 AND tenant_id = $2
                    ))
                    OR EXISTS (
                        SELECT 1 FROM trips
                        WHERE delivery_note_url = $1 AND tenant_id = $2 AND ($6::boolean OR ($7::boolean AND driver_id = $4))
                    )
                    OR ($8::boolean AND EXISTS (
                        SELECT 1 FROM inspection_pins_3d
                        WHERE media_url = $1 AND tenant_id = $2
                    ))`,
                [
                    url,
                    tenantId,
                    hasRole('Admin', 'Boss', 'HR', 'Auditor'),
                    req.user.id,
                    hasRole('Admin', 'Boss', 'FleetManager', 'Auditor'),
                    hasRole('Admin', 'Boss', 'Dispatcher', 'FleetManager', 'Accounts_Payable', 'Accounts_Receivable', 'Auditor'),
                    hasRole('Driver'),
                    hasRole('Admin', 'Boss', 'Mechanic', 'GarageLead', 'Auditor')
                ]
            );
        }

        if (!permitted.rowCount) {
            return res.status(404).json({ error: 'Document not found.' });
        }

        res.set({
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox"
        });

        return res.download(resolvedFile, filename, (error) => {
            if (!error) return;
            if (error.code !== 'ENOENT') console.error('Document download failed:', error);
            if (!res.headersSent) {
                res.status(error.code === 'ENOENT' ? 404 : 500).json({ error: 'Document unavailable.' });
            }
        });
    } catch (error) {
        console.error('Document authorization failed:', error);
        return res.status(500).json({ error: 'Failed to access document.' });
    }
}

router.get('/depot/:filename', (req, res) => download(req, res, 'depot'));
router.get('/garage/:filename', (req, res) => download(req, res, 'garage'));
router.get('/:filename', (req, res) => download(req, res));

module.exports = router;