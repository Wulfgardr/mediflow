import encryptedFields from './backup-encrypted-fields.json';
import { isSealedValue } from './network-patient-lifecycle';

export type SealedTable = 'patients' | 'entries' | 'therapies' | 'observations' | 'checkups'
    | 'prosthetic_prescriptions' | 'service_prescriptions' | 'service_prescription_items';

export function firstUnsealedField(table: SealedTable, values: Record<string, unknown>): string | undefined {
    return encryptedFields[table].find(name => values[name] !== undefined && values[name] !== null && !isSealedValue(values[name]));
}

export function unsealedFieldRefusal(field: string) {
    return { status: 422 as const, value: { error: `Field ${field} must be sealed with ENC:`, code: 'ENCRYPTED_FIELD_REQUIRED' } };
}

export function unsealedPrescriptionRefusal(field: string) {
    return { status: 422 as const, value: { error: 'Aggiorna MediFlow su questo dispositivo per salvare la prescrizione: questa versione non la cifra prima dell’invio. Quanto hai scritto resta nel modulo.',
        field, code: 'ENCRYPTED_FIELD_REQUIRED' } };
}
