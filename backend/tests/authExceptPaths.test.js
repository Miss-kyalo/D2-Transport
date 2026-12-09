const test = require('node:test');
const assert = require('node:assert/strict');
const createAuthExceptPaths = require('../middleware/authExceptPaths');

test('only exact public paths bypass authentication', () => {
    let authenticated = 0;
    let continued = 0;
    const middleware = createAuthExceptPaths(
        (_req, _res, next) => {
            authenticated += 1;
            next();
        },
        [/^\/api\/trips\/public\/track\/DFL-[0-9A-F]{32}$/i]
    );

    middleware(
        { originalUrl: `/api/trips/public/track/DFL-${'A'.repeat(32)}?view=public` },
        {},
        () => {
            continued += 1;
        }
    );
    assert.equal(authenticated, 0);
    assert.equal(continued, 1);

    middleware({ originalUrl: '/api/trips/public/track/DFL-123456' }, {}, () => {
        continued += 1;
    });
    assert.equal(authenticated, 1);
    assert.equal(continued, 2);
});