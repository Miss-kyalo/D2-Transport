function createAuthExceptPaths(authenticate, publicPaths) {
    return (req, res, next) => {
        const pathname = (req.originalUrl || req.url || '').split('?')[0];
        if (publicPaths.some((pattern) => pattern.test(pathname))) {
            return next();
        }
        return authenticate(req, res, next);
    };
}

module.exports = createAuthExceptPaths;
