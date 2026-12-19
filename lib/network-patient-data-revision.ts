import { createHash } from 'node:crypto';
import { and, eq, type SQL } from 'drizzle-orm';
import { dbServer } from './db-server';
import { attachments, checkups, entries, observations, patients, patientsToAmbulatories, prostheticPrescriptions,
    servicePrescriptionItems, servicePrescriptions, therapies } from './schema';
import { activePatients } from './patient-lifecycle';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { NETWORK_ENTRY_READ_CAPABILITY } from './network-entry-read';
import { NETWORK_THERAPY_READ_CAPABILITY } from './network-therapy-read';
import { NETWORK_OBSERVATION_READ_CAPABILITY } from './network-observation-read';
import { NETWORK_CHECKUP_READ_CAPABILITY } from './network-checkup-read';
import { NETWORK_ATTACHMENT_READ_CAPABILITY } from './network-attachment-read';
import { NETWORK_PATIENT_LIFECYCLE_CAPABILITY } from './network-patient-lifecycle';
import { NETWORK_PROSTHETIC_PRESCRIPTION_READ_CAPABILITY } from './prosthetic-prescription-write';
import { NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY } from './service-prescription-write';

export const NETWORK_PATIENT_DATA_REVISION_VIEW = 'revision';
const REVISION_DOMAIN = 'mediflow.network.patient-data-revision.v1';
const MAX_PATIENT_ID_LENGTH = 160;

export type NetworkPatientDataRevisionInput = Readonly<{
    scopeAmbulatoryId: string;
    patientId: string | null;
    grantedCapabilities: readonly string[];
    principal: Readonly<{ userId: string; clientId: string }>;
}>;

type Reader = Pick<typeof dbServer, 'select'>;
type Stamp = Date | number | null | undefined;
const stamp = (value: Stamp) => value instanceof Date ? value.getTime() : value ?? null;

export function parseNetworkPatientDataRevisionPatientId(value: string | null): { ok: true; patientId: string | null } | { ok: false } {
    if (value === null) return { ok: true, patientId: null };
    return value.trim().length > 0 && value.length <= MAX_PATIENT_ID_LENGTH ? { ok: true, patientId: value } : { ok: false };
}

function patientRows(db: Reader, scopeAmbulatoryId: string, includeDeleted: boolean) {
    const filters: SQL[] = [eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId)];
    if (!includeDeleted) filters.push(activePatients());
    return db.select({ id: patients.id, version: patients.version, updatedAt: patients.updatedAt,
        deletedAt: patients.deletedAt, isArchived: patients.isArchived, assignedAt: patientsToAmbulatories.assignedAt })
        .from(patients)
        .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
        .where(and(...filters)).orderBy(patients.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt), stamp(row.deletedAt), row.isArchived ?? null, stamp(row.assignedAt)]);
}

function visibleActivePatient(db: Reader, scopeAmbulatoryId: string, patientId: string): boolean {
    return !!db.select({ id: patients.id }).from(patients)
        .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
        .where(and(eq(patients.id, patientId), eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), activePatients()))
        .get();
}

const SECTIONS: readonly Readonly<{ name: string; capability: string; rows: (db: Reader, patientId: string) => unknown[][] }>[] = [
    { name: 'entries', capability: NETWORK_ENTRY_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: entries.id, version: entries.version, updatedAt: entries.updatedAt, deletedAt: entries.deletedAt })
        .from(entries).where(eq(entries.patientId, patientId)).orderBy(entries.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt), stamp(row.deletedAt)]) },
    { name: 'therapies', capability: NETWORK_THERAPY_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: therapies.id, version: therapies.version, updatedAt: therapies.updatedAt, deletedAt: therapies.deletedAt })
        .from(therapies).where(eq(therapies.patientId, patientId)).orderBy(therapies.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt), stamp(row.deletedAt)]) },
    { name: 'observations', capability: NETWORK_OBSERVATION_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: observations.id, version: observations.version, updatedAt: observations.updatedAt, deletedAt: observations.deletedAt })
        .from(observations).where(eq(observations.patientId, patientId)).orderBy(observations.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt), stamp(row.deletedAt)]) },
    { name: 'checkups', capability: NETWORK_CHECKUP_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: checkups.id, version: checkups.version, updatedAt: checkups.updatedAt, deletedAt: checkups.deletedAt })
        .from(checkups).where(eq(checkups.patientId, patientId)).orderBy(checkups.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt), stamp(row.deletedAt)]) },
    { name: 'attachments', capability: NETWORK_ATTACHMENT_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: attachments.id, revision: attachments.documentRevision, epoch: attachments.documentFreshnessEpoch,
            size: attachments.size, ocrState: attachments.ocrQueueState, ocrUpdatedAt: attachments.ocrQueueUpdatedAt })
        .from(attachments).where(eq(attachments.patientId, patientId)).orderBy(attachments.id).all()
        .map(row => [row.id, row.revision, row.epoch, row.size, row.ocrState ?? null, stamp(row.ocrUpdatedAt)]) },
    { name: 'prosthetic-prescriptions', capability: NETWORK_PROSTHETIC_PRESCRIPTION_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: prostheticPrescriptions.id, version: prostheticPrescriptions.version, updatedAt: prostheticPrescriptions.updatedAt })
        .from(prostheticPrescriptions).where(eq(prostheticPrescriptions.patientId, patientId)).orderBy(prostheticPrescriptions.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt)]) },
    { name: 'service-prescriptions', capability: NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: servicePrescriptions.id, version: servicePrescriptions.version, updatedAt: servicePrescriptions.updatedAt })
        .from(servicePrescriptions).where(eq(servicePrescriptions.patientId, patientId)).orderBy(servicePrescriptions.id).all()
        .map(row => [row.id, row.version, stamp(row.updatedAt)]) },
    { name: 'service-prescription-items', capability: NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY, rows: (db, patientId) => db
        .select({ id: servicePrescriptionItems.id, prescriptionId: servicePrescriptionItems.prescriptionId,
            version: servicePrescriptionItems.version, updatedAt: servicePrescriptionItems.updatedAt })
        .from(servicePrescriptionItems).where(eq(servicePrescriptionItems.patientId, patientId)).orderBy(servicePrescriptionItems.id).all()
        .map(row => [row.id, row.prescriptionId, row.version, stamp(row.updatedAt)]) },
];

export function computeNetworkPatientDataRevision(input: NetworkPatientDataRevisionInput): string {
    const granted = new Set(input.grantedCapabilities);
    const includeDeleted = granted.has(NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
    const sections = SECTIONS.filter(section => granted.has(section.capability));
    const hash = createHash('sha256');
    const write = (value: unknown) => hash.update(`${JSON.stringify(value)}\n`);
    return dbServer.transaction(tx => {
        write([REVISION_DOMAIN, currentArchiveGeneration(), input.scopeAmbulatoryId, input.principal.userId,
            input.principal.clientId, includeDeleted, sections.map(section => section.name), input.patientId]);
        write(patientRows(tx, input.scopeAmbulatoryId, includeDeleted));
        const patientId = input.patientId;
        if (patientId !== null && visibleActivePatient(tx, input.scopeAmbulatoryId, patientId)) {
            for (const section of sections) write([section.name, section.rows(tx, patientId)]);
        } else if (patientId !== null) write('patient-unavailable');
        return hash.digest('hex');
    }, { behavior: 'deferred' });
}
