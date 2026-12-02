import { SECURITY_CONFIG } from './security';

const DIGITS_ONLY = /^[0-9]*$/u;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;

export const PIN_PASSPHRASE_MESSAGE = 'Sembra la passphrase: qui serve il PIN di conferma.';
export const PIN_LENGTH_MESSAGE = `Il PIN ha tra ${SECURITY_CONFIG.PIN_MIN_LENGTH} e ${SECURITY_CONFIG.PIN_MAX_LENGTH} caratteri.`;
export const PIN_DIGIT_RANGE = `da ${SECURITY_CONFIG.PIN_MIN_LENGTH} a ${SECURITY_CONFIG.PIN_MAX_LENGTH} cifre`;
export const PIN_DIGITS_ONLY_MESSAGE = `Il PIN richiede ${PIN_DIGIT_RANGE}.`;

export function isValidConfirmationPin(value: string): boolean {
    return value.length >= SECURITY_CONFIG.PIN_MIN_LENGTH && value.length <= SECURITY_CONFIG.PIN_MAX_LENGTH && !CONTROL_CHAR.test(value);
}

export function confirmationPinError(value: string): string | null {
    if (value.length > SECURITY_CONFIG.PIN_MAX_LENGTH) return PIN_PASSPHRASE_MESSAGE;
    if (CONTROL_CHAR.test(value)) return PIN_LENGTH_MESSAGE;
    return null;
}

export function validateConfirmationPinSubmission(value: string): string | null {
    if (value.length > SECURITY_CONFIG.PIN_MAX_LENGTH) return PIN_PASSPHRASE_MESSAGE;
    if (!isValidConfirmationPin(value)) return PIN_LENGTH_MESSAGE;
    return null;
}

export function isValidNumericPin(value: unknown): value is string {
    return typeof value === 'string' && isValidConfirmationPin(value) && DIGITS_ONLY.test(value);
}

export function numericPinError(value: string): string | null {
    if (value.length > SECURITY_CONFIG.PIN_MAX_LENGTH) return PIN_PASSPHRASE_MESSAGE;
    if (value !== '' && !DIGITS_ONLY.test(value)) return PIN_DIGITS_ONLY_MESSAGE;
    return null;
}

export function validateNumericPinSubmission(value: string): string | null {
    if (value.length > SECURITY_CONFIG.PIN_MAX_LENGTH) return PIN_PASSPHRASE_MESSAGE;
    if (!isValidNumericPin(value)) return PIN_DIGITS_ONLY_MESSAGE;
    return null;
}

export function isStoredConfirmationPin(value: unknown): value is string {
    return typeof value === 'string' && value.length >= SECURITY_CONFIG.PIN_MIN_LENGTH
        && value.length <= SECURITY_CONFIG.LEGACY_PIN_MAX_LENGTH;
}

export const LEGACY_PIN_HEADER = 'x-mediflow-legacy-pin';

export function acceptsConfirmationPin(value: unknown, headers: Headers, format: 'text' | 'numeric'): value is string {
    if (typeof value !== 'string') return false;
    const valid = format === 'numeric' ? isValidNumericPin(value) : isValidConfirmationPin(value);
    return valid || (headers.get(LEGACY_PIN_HEADER) === 'confirmed' && isStoredConfirmationPin(value));
}
