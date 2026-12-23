export type PairingReconnectionClass =
    | 'trusted'
    | 're_login_required'
    | 're_pairing_required'
    | 'wait_mode_enabled'
    | 'locked_out_wait';

export type PairingRevocationEvent =
    | 'logout'
    | 'pin_change'
    | 'mode_disable'
    | 'client_dissociate'
    | 'admin_reset'
    | 'host_revoke';

export type PairingRevocationEffect = Readonly<{
    invalidatesPairedToken: boolean;
    makesPairedTokenInert: boolean;
    invalidatesOperatorSessions: 'none' | 'current' | 'all';
    clearsLockout: boolean;
}>;

// Semantica di clearsLockout: indica un azzeramento IN-PLACE dei contatori di
// lockout per un utente che continua a esistere (come fa il cambio PIN).
// admin_reset resta false: distrugge gli utenti e con essi lo stato di
// lockout, ma non e' un azzeramento dei contatori di un account che
// sopravvive.
export const REVOCATION_EFFECTS: Readonly<Record<PairingRevocationEvent, PairingRevocationEffect>> =
    Object.freeze({
        logout: Object.freeze({
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'current',
            clearsLockout: false,
        }),
        pin_change: Object.freeze({
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: true,
        }),
        mode_disable: Object.freeze({
            invalidatesPairedToken: false,
            makesPairedTokenInert: true,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        }),
        client_dissociate: Object.freeze({
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        }),
        admin_reset: Object.freeze({
            invalidatesPairedToken: false,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'all',
            clearsLockout: false,
        }),
        host_revoke: Object.freeze({
            invalidatesPairedToken: true,
            makesPairedTokenInert: false,
            invalidatesOperatorSessions: 'none',
            clearsLockout: false,
        }),
    });
