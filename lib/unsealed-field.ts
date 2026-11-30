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

function clientUpgradeRequired(field: string, error: string) {
    return { error, field, code: 'ENCRYPTED_FIELD_REQUIRED' };
}

export function unsealedPrescriptionRefusal(field: string) {
    return { status: 422 as const, value: clientUpgradeRequired(field,
        'Aggiorna MediFlow su questo dispositivo per salvare la prescrizione. Quanto hai scritto resta nel modulo.') };
}

export function unsealedPatientProfileRefusal(field: string, operation: 'create' | 'update') {
    const action = operation === 'create' ? 'creare la scheda' : 'salvare le modifiche alla scheda';
    return { status: 400 as const, value: clientUpgradeRequired(field, `Aggiorna MediFlow su questo dispositivo per ${action}.`) };
}
