import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AUTH_INVALID_CREDENTIALS_CODE,
    AUTH_LOCKED_CODE,
    AUTH_LOCKOUT_MAX_FAILURES,
    createInvalidCredentialsResponse,
    createLockoutResponse,
    isLockoutActive,
} from './auth-lockout';

test('isLockoutActive returns the lock expiry when still active', () => {
    const now = new Date('2026-03-17T10:00:00.000Z');
    const lockedUntil = new Date(now.getTime() + 60_000);
    assert.equal(
        isLockoutActive({
            failedLoginAttempts: AUTH_LOCKOUT_MAX_FAILURES,
            firstFailedLoginAt: now,
            lockedUntil,
        }, now)?.toISOString(),
        lockedUntil.toISOString(),
    );
});

test('isLockoutActive ignores expired locks', () => {
    const now = new Date('2026-03-17T10:00:00.000Z');
    assert.equal(
        isLockoutActive({
            failedLoginAttempts: 0,
            firstFailedLoginAt: null,
            lockedUntil: new Date(now.getTime() - 1000),
        }, now),
        null,
    );
});

test('createInvalidCredentialsResponse returns 401 with standard code', () => {
    const response = createInvalidCredentialsResponse(2);

    assert.equal(response.status, 401);
    assert.equal(response.body.code, AUTH_INVALID_CREDENTIALS_CODE);
    assert.equal(response.body.remainingAttempts, 2);
    assert.match(response.body.message, /Tentativi rimasti: 2/);
    assert.equal(response.retryAfterSeconds, undefined);
});

test('createLockoutResponse rounds retry-after up to the next second', () => {
    const now = new Date('2026-03-17T10:00:00.000Z');
    const response = createLockoutResponse(new Date(now.getTime() + 1_500), now);

    assert.equal(response.retryAfterSeconds, 2);
    assert.equal(response.body.code, AUTH_LOCKED_CODE);
});
