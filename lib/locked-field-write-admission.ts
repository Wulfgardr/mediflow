import encryptedFields from './backup-encrypted-fields.json';
import { isLockedDataPlaceholder } from './locked-field-guard';

export const LOCKED_FIELD_PLACEHOLDER_REJECTED = 'LOCKED_FIELD_PLACEHOLDER_REJECTED';
export const LOCKED_FIELD_WRITE_MESSAGE = 'Un campo non è leggibile con la chiave di questa sessione: nessuna modifica.';

export function rejectLockedFieldWrite(
    table: keyof typeof encryptedFields,
    values: Readonly<Record<string, unknown>>,
) {
    const field = encryptedFields[table].find(name => {
        const value = Object.hasOwn(values, name) ? values[name] : undefined;
        return typeof value === 'string' && isLockedDataPlaceholder(value.trim());
    });
    if (field === undefined) return null;
    return { status: 400 as const, value: {
        code: LOCKED_FIELD_PLACEHOLDER_REJECTED,
        error: LOCKED_FIELD_WRITE_MESSAGE,
        field,
    } };
}
