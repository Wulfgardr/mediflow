export const AUTH_LOCKOUT_MAX_FAILURES = 5;
export const AUTH_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_LOCKOUT_DURATION_MS = 15 * 60 * 1000;
export const AUTH_INVALID_CREDENTIALS_CODE = 'AUTH_INVALID_CREDENTIALS';
export const AUTH_LOCKED_CODE = 'AUTH_LOCKED';

type LockoutState = {
    failedLoginAttempts: number | null | undefined;
    firstFailedLoginAt: Date | string | number | null | undefined;
    lockedUntil: Date | string | number | null | undefined;
};

export type LockoutFailureResult = {
    failedLoginAttempts: number;
    firstFailedLoginAt: Date;
    lockedUntil: Date | null;
    remainingAttempts: number;
    isLocked: boolean;
};

export type AuthFailureResponse = {
    status: 401 | 423;
    body: {
        error: string;
        code: string;
        message: string;
        remainingAttempts?: number;
        retryAfterSeconds?: number;
        lockedUntil?: string;
    };
    retryAfterSeconds?: number;
};

export type AuthFailurePayload = {
    error: string;
    code: string;
    message: string;
    remainingAttempts?: number;
    failedLoginAttempts?: number;
    retryAfterSeconds?: number;
    lockedUntil?: string;
};

export function normalizeLockoutDate(value: Date | string | number | null | undefined): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

export function isLockoutActive(state: LockoutState, now: Date = new Date()): Date | null {
    const lockedUntil = normalizeLockoutDate(state.lockedUntil);
    if (!lockedUntil) return null;
    return lockedUntil.getTime() > now.getTime() ? lockedUntil : null;
}

export function getRetryAfterSeconds(lockedUntil: Date, now: Date = new Date()): number {
    return Math.max(1, Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000));
}

export function resetLockoutState() {
    return {
        failedLoginAttempts: 0,
        firstFailedLoginAt: null,
        lockedUntil: null,
    };
}

export function createInvalidCredentialsResponse(remainingAttempts?: number): AuthFailureResponse {
    const message = typeof remainingAttempts === 'number' && remainingAttempts > 0
        ? `PIN non valido. Tentativi rimasti: ${remainingAttempts}.`
        : 'PIN non valido.';

    return {
        status: 401,
        body: {
            error: 'Invalid credentials',
            code: AUTH_INVALID_CREDENTIALS_CODE,
            message,
            ...(typeof remainingAttempts === 'number' ? { remainingAttempts } : {}),
        },
    };
}

export function createLockoutResponse(lockedUntil: Date, now: Date = new Date()): AuthFailureResponse {
    const retryAfterSeconds = getRetryAfterSeconds(lockedUntil, now);
    const retryAfterMinutes = Math.max(Math.ceil(retryAfterSeconds / 60), 1);
    return {
        status: 423,
        body: {
            error: 'Account temporarily locked',
            code: AUTH_LOCKED_CODE,
            message: `Troppi tentativi falliti. Riprova tra ${retryAfterMinutes} minuti.`,
            retryAfterSeconds,
            lockedUntil: lockedUntil.toISOString(),
        },
        retryAfterSeconds,
    };
}

export function createInvalidCredentialsPayload(
    result?: Pick<LockoutFailureResult, 'remainingAttempts' | 'failedLoginAttempts'>,
): AuthFailurePayload {
    return {
        ...createInvalidCredentialsResponse(result?.remainingAttempts).body,
        failedLoginAttempts: result?.failedLoginAttempts,
    };
}

export function createLockedPayload(
    lockedUntil: Date,
    failedLoginAttempts: number = AUTH_LOCKOUT_MAX_FAILURES,
): AuthFailurePayload {
    return {
        ...createLockoutResponse(lockedUntil).body,
        failedLoginAttempts,
    };
}
