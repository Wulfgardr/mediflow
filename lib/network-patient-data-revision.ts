import { createHash, type Hash } from 'node:crypto';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { dbServer } from './db-server';
import { attachments, checkups, entries, observations, patients, patientsToAmbulatories, prostheticPrescriptions,
    servicePrescriptionItems, servicePrescriptions, therapies } from './schema';
import { activePatients, ofActivePatient } from './patient-lifecycle';
import { parseCheckupStatus, parseTherapyStatus } from './status-normalization';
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
export const NETWORK_COLLECTION_REVISIONS_VIEW = 'collection-revisions';
const REVISION_DOMAIN = 'mediflow.network.patient-data-revision.v1';
const COLLECTION_REVISIONS_DOMAIN = 'mediflow.network.collection-revisions.v1';
const MAX_PATIENT_ID_LENGTH = 160;

export type NetworkPatientDataRevisionInput = Readonly<{
    scopeAmbulatoryId: string;
    patientId: string | null;
    grantedCapabilities: readonly string[];
    principal: Readonly<{ userId: string; clientId: string }>;
}>;

type Reader = Pick<typeof dbServer, 'select'>;
type Section = Readonly<{
    name: string;
    capability: string;
    table: SQLiteTable & Record<'id' | 'patientId', SQLiteColumn>;
    columns: Record<string, SQLiteColumn>;
}>;

const stamp = (value: unknown) => value instanceof Date ? value.getTime() : value ?? null;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

export function isNetworkPatientDataRevisionPatientId(value: string | null): boolean {
    return value === null || (value.trim().length > 0 && value.length <= MAX_PATIENT_ID_LENGTH);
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

const versioned = (table: Record<'id' | 'version' | 'updatedAt', SQLiteColumn>) =>
    ({ id: table.id, version: table.version, updatedAt: table.updatedAt });
const deletable = (table: Record<'id' | 'version' | 'updatedAt' | 'deletedAt', SQLiteColumn>) =>
    ({ ...versioned(table), deletedAt: table.deletedAt });

const ENTRIES: Section = { name: 'entries', capability: NETWORK_ENTRY_READ_CAPABILITY, table: entries, columns: deletable(entries) };
const THERAPIES: Section = { name: 'therapies', capability: NETWORK_THERAPY_READ_CAPABILITY, table: therapies, columns: deletable(therapies) };
const CHECKUPS: Section = { name: 'checkups', capability: NETWORK_CHECKUP_READ_CAPABILITY, table: checkups, columns: deletable(checkups) };

const SECTIONS: readonly Section[] = [
    ENTRIES,
    THERAPIES,
    { name: 'observations', capability: NETWORK_OBSERVATION_READ_CAPABILITY, table: observations, columns: deletable(observations) },
    CHECKUPS,
    { name: 'attachments', capability: NETWORK_ATTACHMENT_READ_CAPABILITY, table: attachments,
        columns: { id: attachments.id, revision: attachments.documentRevision, epoch: attachments.documentFreshnessEpoch,
            size: attachments.size, ocrState: attachments.ocrQueueState, ocrUpdatedAt: attachments.ocrQueueUpdatedAt } },
    { name: 'prosthetic-prescriptions', capability: NETWORK_PROSTHETIC_PRESCRIPTION_READ_CAPABILITY,
        table: prostheticPrescriptions, columns: versioned(prostheticPrescriptions) },
    { name: 'service-prescriptions', capability: NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY,
        table: servicePrescriptions, columns: versioned(servicePrescriptions) },
    { name: 'service-prescription-items', capability: NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY, table: servicePrescriptionItems,
        columns: { id: servicePrescriptionItems.id, prescriptionId: servicePrescriptionItems.prescriptionId,
            version: servicePrescriptionItems.version, updatedAt: servicePrescriptionItems.updatedAt } },
];

const COPIED_COLLECTIONS: readonly (Section & Readonly<{ parseStatus: (value: unknown) => string | null }>)[] = [
    { ...ENTRIES, parseStatus: () => null },
    { ...THERAPIES, columns: { ...THERAPIES.columns, status: therapies.status }, parseStatus: parseTherapyStatus },
    { ...CHECKUPS, columns: { ...CHECKUPS.columns, status: checkups.status }, parseStatus: parseCheckupStatus },
];

function sectionRows(db: Reader, { table, columns }: Section, patientId: string) {
    return db.select(columns).from(table).where(eq(table.patientId, patientId)).orderBy(table.id).all()
        .map(row => Object.values(row).map(stamp));
}

export function computeNetworkPatientDataRevision(input: NetworkPatientDataRevisionInput): string {
    const { scopeAmbulatoryId, patientId } = input;
    const granted = new Set(input.grantedCapabilities);
    const includeDeleted = granted.has(NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
    const sections = SECTIONS.filter(section => granted.has(section.capability));
    const hash = createHash('sha256');
    const write = (value: unknown) => hash.update(line(value));
    return dbServer.transaction(tx => {
        write([REVISION_DOMAIN, currentArchiveGeneration(), scopeAmbulatoryId, input.principal.userId,
            input.principal.clientId, includeDeleted, sections.map(section => section.name), patientId]);
        const listed = patientRows(tx, scopeAmbulatoryId, includeDeleted);
        write(listed);
        if (patientId !== null) {
            if (listed.some(([id, , , deletedAt]) => id === patientId && deletedAt === null)) {
                for (const section of sections) write([section.name, sectionRows(tx, section, patientId)]);
            } else write('patient-unavailable');
        }
        return hash.digest('hex');
    }, { behavior: 'deferred' });
}

export function computeNetworkCollectionRevisions(input: Omit<NetworkPatientDataRevisionInput, 'patientId'>): Record<string, string> {
    const collections = COPIED_COLLECTIONS.filter(collection => input.grantedCapabilities.includes(collection.capability));
    return dbServer.transaction(tx => {
        const context = [COLLECTION_REVISIONS_DOMAIN, currentArchiveGeneration(), input.scopeAmbulatoryId, input.principal.userId,
            input.principal.clientId, collections.map(collection => collection.name)];
        const members = tx.select({ id: patientsToAmbulatories.patientId }).from(patientsToAmbulatories)
            .where(and(eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId)));
        const hashes = new Map<unknown, Hash>(members.all().map(({ id }) => [id, createHash('sha256').update(line([...context, id]))]));
        for (const { name, table, columns, parseStatus } of collections) {
            const rows = tx.select<Section['columns']>({ ...columns, patientId: table.patientId }).from(table)
                .where(inArray(table.patientId, members)).orderBy(table.id).all();
            for (const { patientId, status, ...row } of rows) {
                hashes.get(patientId)?.update(line([name, ...Object.values(row).map(stamp), parseStatus(status)]));
            }
        }
        return Object.fromEntries([...hashes].map(([id, hash]) => [id, hash.digest('hex')]));
    }, { behavior: 'deferred' });
}
