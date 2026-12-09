function createAuthExceptPaths(authenticate, publicPaths = []) {
    const patterns = Array.isArray(publicPaths) ? publicPaths : [];

    return (req, res, next) => {
        const pathname = (req.originalUrl || req.url || '').split('?')[0];
        const isPublic = patterns.some((pattern) => {
            if (pattern instanceof RegExp) {
                if (pattern.global || pattern.sticky) {
                    pattern.lastIndex = 0;
                }
                return pattern.test(pathname);
            }
            return typeof pattern === 'string' && pathname === pattern;
        });

        if (isPublic) {
            if (!req.tenantId) {
                const headerTenant = req.get?.('x-tenant-id') || req.headers?.['x-tenant-id'];
                req.tenantId = typeof headerTenant === 'string' && headerTenant.trim()
                    ? headerTenant.trim()
                    : 'default_tenant';
            }
            return next();
        }

        return authenticate(req, res, next);
    };
}

module.exports = createAuthExceptPaths;