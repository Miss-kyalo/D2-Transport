const fs = require('fs');
const multer = require('multer');
const path = require('path');
const { randomUUID } = require('crypto');

const baseUploadDir = path.resolve(__dirname, '../uploads/garage');
const extensionsByMime = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp'
};

fs.mkdirSync(baseUploadDir, { recursive: true });

function resolveTenantSegment(req) {
    const raw = req?.tenantId || req?.user?.tenant_id || req?.headers?.['x-tenant-id'] || 'default_tenant';
    const safe = String(raw).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    return safe || 'default_tenant';
}

const storage = multer.diskStorage({
    destination: (req, _file, callback) => {
        const tenantDir = path.join(baseUploadDir, resolveTenantSegment(req));
        fs.mkdirSync(tenantDir, { recursive: true });
        return callback(null, tenantDir);
    },
    filename: (_req, file, callback) => {
        const ext = extensionsByMime[file.mimetype] || '';
        return callback(null, `${randomUUID()}${ext}`);
    }
});

module.exports = multer({
    storage,
    limits: { fileSize: 6 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        if (!Object.hasOwn(extensionsByMime, file.mimetype)) {
            const err = new Error('Choose a JPEG, PNG, or WebP image.');
            err.status = 400;
            err.code = 'INVALID_FILE_TYPE';
            return callback(err);
        }
        return callback(null, true);
    }
});