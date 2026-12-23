import assert from 'node:assert/strict';
import test from 'node:test';

import { REVOCATION_EFFECTS } from './network-pairing-lifecycle.ts';

test('REVOCATION_EFFECTS is complete, exact, and deeply frozen', () => {
    assert.deepEqual(Object.keys(REVOCATION_EFFECTS), [
        'logout',
        'pin_change',
        'mode_disable',
        'client_dissociate',
        'admin_reset',
        'host_revoke',
    ]);
    assert.deepEqual(REVOCATION_EFFECTS, {
        logout: {
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'current',
            clearsLockout: false,
        },
        pin_change: {
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: true,
        },
        mode_disable: {
            invalidatesPairedToken: false,
            makesPairedTokenInert: true,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        },
        client_dissociate: {
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        },
        admin_reset: {
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'all',
            clearsLockout: false,
        },
        host_revoke: {
            invalidatesPairedToken: true,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        },
    });
    assert.equal(Object.isFrozen(REVOCATION_EFFECTS), true);
    for (const effect of Object.values(REVOCATION_EFFECTS)) {
        assert.equal(Object.isFrozen(effect), true);
    }
});
