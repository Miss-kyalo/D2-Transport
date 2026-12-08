const fs = require('fs');
const multer = require('multer');
const path = require('path');
const { randomUUID } = require('crypto');

const uploadDir = path.resolve(__dirname, '../uploads/garage');
const extensionsByMime = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp'
};

fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, uploadDir),
    filename: (_req, file, callback) => callback(null, `${randomUUID()}${extensionsByMime[file.mimetype]}`)
});

module.exports = multer({
    storage,
    limits: { fileSize: 6 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        if (!Object.hasOwn(extensionsByMime, file.mimetype)) {
            return callback(new Error('Choose a JPEG, PNG, or WebP image.'));
        }
        return callback(null, true);
    }
});
