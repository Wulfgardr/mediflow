import { and, eq, inArray } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { patients, patientsToAmbulatories } from './schema';
import { isPatientNamesake, patientDisplayName, normalizeIdentifierValue, PATIENT_IDENTIFIER_DUPLICATE, type PatientIdentifierType } from './patient-identity';
import { activePatients } from './patient-lifecycle';

export { PATIENT_IDENTIFIER_DUPLICATE, PatientIdentifierConflictError } from './patient-identity';

type Reader = Pick<typeof dbServer, 'select'>;
type PatientIdentifier = {
    id: string;
    identifierType: PatientIdentifierType;
    taxCode: string;
    ambulatoryId?: string | null;
};
type MembershipChange =
    | { operation: 'assign'; targetAmbulatoryId: string }
    | { operation: 'move'; targetAmbulatoryId: string; sourceAmbulatoryId?: string };

function identifierKey(patient: PatientIdentifier): string {
    return JSON.stringify([patient.identifierType, normalizeIdentifierValue(patient.identifierType, patient.taxCode)]);
}

function readMemberships(tx: Reader, patientId: string): Set<string> {
    return new Set(tx.select({ ambulatoryId: patientsToAmbulatories.ambulatoryId }).from(patientsToAmbulatories)
        .where(eq(patientsToAmbulatories.patientId, patientId)).all().map(row => row.ambulatoryId));
}

export function findPatientIdentifierConflict(
    tx: Reader,
    inputs: readonly PatientIdentifier[],
    { membershipChange, visibleAmbulatoryId }: { membershipChange?: MembershipChange; visibleAmbulatoryId?: string } = {},
): { code: typeof PATIENT_IDENTIFIER_DUPLICATE.code; error: string } | null {
    const checked = inputs.filter(patient => patient.identifierType !== 'none' && patient.taxCode);
    if (!checked.length) return null;
    const types = [...new Set(checked.map(patient => patient.identifierType))];
    const active = tx.select({
        id: patients.id, identifierType: patients.identifierType, taxCode: patients.taxCode,
        ambulatoryId: patients.ambulatoryId, firstName: patients.firstName, lastName: patients.lastName,
    }).from(patients).where(and(activePatients(), inArray(patients.identifierType, types))).orderBy(patients.id).all();
    const byIdentifier = Map.groupBy(active, identifierKey);

    const changedIds = new Set(inputs.map(patient => patient.id));
    const scopes = new Map<string, Set<string>>();
    function resultingScopes(patient: PatientIdentifier): Set<string> {
        const cached = scopes.get(patient.id);
        if (cached) return cached;
        const result = readMemberships(tx, patient.id);
        const change = changedIds.has(patient.id) ? membershipChange : undefined;
        if (change?.operation === 'move') {
            if (change.sourceAmbulatoryId) result.delete(change.sourceAmbulatoryId);
        } else if (patient.ambulatoryId) {
            result.add(patient.ambulatoryId);
        }
        if (change) result.add(change.targetAmbulatoryId);
        scopes.set(patient.id, result);
        return result;
    }

    let conflictOutsideScope = false;
    for (const patient of checked) {
        const sharedWith = resultingScopes(patient);
        if (!sharedWith.size) continue;
        for (const other of byIdentifier.get(identifierKey(patient)) ?? []) {
            if (other.id === patient.id || ![...resultingScopes(other)].some(id => sharedWith.has(id))) continue;
            if (visibleAmbulatoryId && !readMemberships(tx, other.id).has(visibleAmbulatoryId)) {
                conflictOutsideScope = true;
                continue;
            }
            return {
                code: PATIENT_IDENTIFIER_DUPLICATE.code,
                error: `La scheda di ${patientDisplayName(other, 'given-first')} ha già questo identificativo. Aprila per verificare a chi appartiene.`,
            };
        }
    }

    return conflictOutsideScope ? {
        code: PATIENT_IDENTIFIER_DUPLICATE.code,
        error: 'Una scheda in un altro ambulatorio ha già questo identificativo. Apri MediFlow sul Web e cerca l’identificativo prima di riprovare.',
    } : null;
}

export function findPatientNamesakes(tx: Reader, identity: Parameters<typeof isPatientNamesake>[0], ambulatoryId: string) {
    return tx.select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, taxCode: patients.taxCode,
        birthDate: patients.birthDate, birthYear: patients.birthYear, isArchived: patients.isArchived, version: patients.version }).from(patients)
        .innerJoin(patientsToAmbulatories, eq(patientsToAmbulatories.patientId, patients.id))
        .where(and(eq(patientsToAmbulatories.ambulatoryId, ambulatoryId), activePatients())).orderBy(patients.id).all()
        .filter(patient => isPatientNamesake(identity, patient));
}

export function hasPatientIdentifierConflict(tx: Reader, input: PatientIdentifier): boolean {
    return findPatientIdentifierConflict(tx, [input]) !== null;
}
