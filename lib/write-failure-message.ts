import { ApiConflictError } from './db';
import { LEGACY_REVISION_MESSAGE } from './diary-revision-envelope';
import { LOCKED_FIELD_WRITE_MESSAGE } from './locked-field-write-admission';
import { PatientIdentifierConflictError } from './patient-identity';
import { PROSTHETICS_WRITE_REFUSALS } from './reference-data/prosthetics-catalog-contract';

export const WRITE_CONFLICT_MESSAGE = 'Il dato è stato modificato altrove. Ricarica e riprova.';

const READABLE_REFUSALS: ReadonlySet<string> = new Set([
    LOCKED_FIELD_WRITE_MESSAGE,
    LEGACY_REVISION_MESSAGE,
    ...Object.values(PROSTHETICS_WRITE_REFUSALS),
]);

export function writeFailureMessage(error: unknown, fallback: string): string {
    if (error instanceof ApiConflictError) return WRITE_CONFLICT_MESSAGE;
    if (error instanceof PatientIdentifierConflictError) return error.message;
    if (error instanceof Error && READABLE_REFUSALS.has(error.message)) return error.message;
    return fallback;
}
