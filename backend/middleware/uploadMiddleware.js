const fs = require('fs');
const multer = require('multer');
const path = require('path');
const { randomUUID } = require('crypto');

const baseUploadDir = path.join(__dirname, '..', 'uploads');
const allowedExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf']);

fs.mkdirSync(baseUploadDir, { recursive: true });

function resolveTenantSegment(req) {
    const raw = req?.tenantId || req?.user?.tenant_id || req?.headers?.['x-tenant-id'] || 'default_tenant';
    const safe = String(raw).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    return safe || 'default_tenant';
}

function resolveSafeExtension(originalname) {
    const ext = path.extname(String(originalname || '')).toLowerCase();
    return allowedExtensions.has(ext) ? ext : '';
}

const storage = multer.diskStorage({
    destination: (req, _file, callback) => {
        const tenantDir = path.join(baseUploadDir, resolveTenantSegment(req));
        fs.mkdirSync(tenantDir, { recursive: true });
        return callback(null, tenantDir);
    },
    filename: (_req, file, callback) => {
        const ext = resolveSafeExtension(file.originalname);
        return callback(null, `${randomUUID()}${ext}`);
    }
});

module.exports = multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        const ext = resolveSafeExtension(file.originalname);
        if (!ext) {
            const err = new Error('Unsupported document format. Allowed: JPG, PNG, WebP, PDF.');
            err.status = 400;
            err.code = 'INVALID_FILE_TYPE';
            return callback(err);
        }
        return callback(null, true);
    }
});