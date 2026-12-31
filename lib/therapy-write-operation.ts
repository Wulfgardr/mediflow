import { currentReconciliation, reconciliationConflict } from './dossier-reconciliation';
import { clinicalDayInRome } from './clinical-date';
import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import type { NetworkPatientCommitGuard } from './network-patient-commit-authority';
/* one ordinary therapy create/update authority; no generic clinical CRUD or headless path. */
import { sameDay, sameDosage } from './domain/documents/dossier-clinical-equality';
import { relatedMedicine } from './domain/documents/therapy-evidence';
import { and, eq, isNull } from 'drizzle-orm';
import { dbServer } from './db-server';
import { activePatients } from './patient-lifecycle';
import { parseRedactedMetadata, writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { auditEvents, patients, patientsToAmbulatories, therapies } from './schema';
import { buildVersionConflictPayload } from './version-concurrency';
import { planTherapyStatusChange } from './clinical-status-transitions';
import { parseTherapyStatus } from './status-normalization';

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type Mode = 'web' | 'v1' | 'network';
type Result = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409; value: Record<string, unknown> };
type CreateInput = {
    patientId: string; therapyId: string; values: typeof therapies.$inferInsert; changedFields: string[];
    mode: Mode; dossier?: boolean; reconciliation?: unknown; scopeAmbulatoryId?: string; audit: RequiredAuditContext; authorizeCommit?: NetworkPatientCommitGuard;
};
export type TherapyUpdateInput = {
    patientId?: string; therapyId: string; expectedVersion: number; request?: Request;
    values: Partial<typeof therapies.$inferInsert>; changedFields: string[];
    mode: Mode; scopeAmbulatoryId?: string; audit: RequiredAuditContext; authorizeCommit?: NetworkPatientCommitGuard; occurredAt?: Date;
};

function invalidTherapyPeriod(startDate: Date | null | undefined, endDate: Date | null | undefined, reportedOn?: string | null): Result | null {
    if (reportedOn && startDate && clinicalDayInRome(startDate) > reportedOn) return { status: 400, value: { error: 'L’inizio è successivo al riscontro di assunzione.' } };
    return startDate && endDate && endDate < startDate
        ? { status: 400, value: { error: 'La fine della terapia precede l’inizio.' } } : null;
}

function networkScopeContains(tx: Tx, patientId: string, ambulatoryId: string): boolean {
    return Boolean(tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories).where(and(eq(patientsToAmbulatories.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, ambulatoryId))).get());
}

function activeParentExists(tx: Tx, patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients())).get());
}

const GENERATED_END_DATE = 'therapy-create:generated-end-date';

function matchesTherapyCreate(tx: Tx, input: CreateInput, existing: typeof therapies.$inferSelect): boolean {
    if (existing.patientId !== input.patientId || existing.version !== 1 || existing.deletedAt != null) return false;
    const { createdAt, updatedAt, ...requested } = input.values;
    const generatedEndDate = requested.endDate == null && requested.status === 'completed';
    const values: Record<string, unknown> = existing;
    const sameFields = Object.entries(requested).every(([key, value]) => {
        if (key === 'endDate' && generatedEndDate) return true;
        if (value instanceof Date) return (values[key] as Date | null)?.getTime() === Math.floor(value.getTime() / 1000) * 1000;
        return (values[key] ?? null) === (value ?? null);
    });
    if (!sameFields) return false;
    const pairedFlag = input.audit.flags.find(flag => flag.startsWith('paired-client:'));
    if (!pairedFlag || !input.audit.archiveGeneration) return false;
    const receipt = tx.select({ metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(
        eq(auditEvents.actorRef, input.audit.actorRef), eq(auditEvents.sourceSurface, 'native'),
        eq(auditEvents.eventType, 'therapy.created'), eq(auditEvents.outcome, 'success'),
        eq(auditEvents.subjectType, 'therapy'), eq(auditEvents.subjectRef, input.therapyId),
    )).get();
    const metadata = parseRedactedMetadata(receipt?.metadata ?? null);
    return metadata?.resourceVersion === 1 && metadata.flags?.includes(pairedFlag) === true
        && metadata.flags.includes(GENERATED_END_DATE) === generatedEndDate;
}

/* IMMEDIATE serializes the admission, duplicate check, row insert and required audit. */
export function createTherapyOperation(input: CreateInput): Result {
    return dbServer.transaction((tx) => createTherapyOperationInTransaction(tx, input), { behavior: 'immediate' });
}

export function createTherapyOperationInTransaction(tx: Tx, input: CreateInput): Result {
    const denial = input.authorizeCommit?.(tx);
    if (denial) return denial;
    const refused = input.mode === 'web' ? rejectLockedFieldWrite('therapies', input.values) : null;
    if (refused) return refused;
    const admitted = (input.mode !== 'network' || networkScopeContains(tx, input.patientId, input.scopeAmbulatoryId!))
        && activeParentExists(tx, input.patientId);
    if (!admitted) return { status: 404, value: { error: input.mode === 'network' ? 'Not found' : 'Patient not found' } };

    const source = input.reconciliation === undefined ? {} : currentReconciliation(tx, input.patientId, input.reconciliation, 'therapy');
    if (!source) return reconciliationConflict;
    const duplicate = tx.select().from(therapies).where(eq(therapies.id, input.therapyId)).get();
    if ((input.dossier || input.reconciliation !== undefined) && tx.select().from(therapies).where(and(eq(therapies.patientId, input.patientId), isNull(therapies.deletedAt))).all()
        .some(row => relatedMedicine(row, input.values) && (parseTherapyStatus(input.values.status) !== 'completed' && parseTherapyStatus(row.status) !== 'completed'
            || sameDay(row.startDate, input.values.startDate) && sameDosage(row.dosage, input.values.dosage)))) return { status: 409, value: { error: 'Conflict' } };
    if (duplicate) return input.mode === 'network' && matchesTherapyCreate(tx, input, duplicate)
        ? { status: 200, value: { id: input.therapyId, version: 1, idempotent: true } }
        : { status: 409, value: { error: 'Conflict' } };
    const values = parseTherapyStatus(input.values.status) === 'completed' && !input.values.endDate
        ? { ...input.values, endDate: new Date() } : input.values;
    if (values.status === 'unverified' && (values.endDate || values.reportedOn || values.reportSource)) {
        return { status: 400, value: { error: 'Verifica i dati di assunzione.' } };
    }
    if (!values.startDate && values.status !== 'unverified' && (!values.reportSource || !values.reportedOn || values.status !== 'active' || values.endDate)) {
        return { status: 400, value: { error: 'Per una terapia in corso senza inizio indica la fonte e la data del riscontro.' } };
    }
    const invalidPeriod = invalidTherapyPeriod(values.startDate, values.endDate, values.reportedOn);
    if (invalidPeriod) return invalidPeriod;
    const inserted = tx.insert(therapies).values({ ...values, ...source }).run();
    if (inserted.changes !== 1) throw new Error('Therapy create did not write exactly one row');
    writeAuditEventInTransaction(tx, {
        eventType: 'therapy.created', outcome: 'success',
        archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
        subjectType: 'therapy', subjectRef: input.therapyId,
        sourceSurface: input.audit.sourceSurface, agentProvenance: input.audit.agentProvenance, requestId: input.audit.requestId,
        redactedMetadata: { changedFields: values === input.values || input.changedFields.includes('endDate')
            ? [...input.changedFields] : [...input.changedFields, 'endDate'], resourceVersion: 1,
            flags: input.mode === 'network' && values !== input.values
                ? [...input.audit.flags, GENERATED_END_DATE] : input.audit.flags },
    });
    return { status: 201, value: { id: input.therapyId, version: 1 } };
}

/* a matched UPDATE IGNORE is an integrity fault, not an optimistic 409. */
export function updateTherapyOperationInTransaction(tx: Tx, input: TherapyUpdateInput): Result & { auditEventId?: string } {
    const denial = input.authorizeCommit?.(tx);
    if (denial) return denial;
    const refused = rejectUnreadFieldWrite('therapies', input.values, input.request, input.therapyId);
    if (refused) return refused;
    const existing = input.mode === 'network'
        ? tx.select({ therapy: therapies }).from(therapies)
            .innerJoin(patientsToAmbulatories, eq(therapies.patientId, patientsToAmbulatories.patientId))
            .where(and(eq(therapies.id, input.therapyId), eq(therapies.patientId, input.patientId!),
                eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId!))).get()?.therapy
        : tx.select().from(therapies).where(input.mode === 'v1'
            ? and(eq(therapies.id, input.therapyId), eq(therapies.patientId, input.patientId!))
            : eq(therapies.id, input.therapyId)).get();
    if (!existing) return { status: 404, value: { error: 'Not found' } };
    if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
    if (existing.version !== input.expectedVersion) return { status: 409,
        value: buildVersionConflictPayload('therapy', input.expectedVersion, input.therapyId, existing) as unknown as Record<string, unknown> };
    // WUL-800: passaggio di stato e data di fine coerenti; gli alias salvati valgono come lo stato canonico.
    if (input.values.startDate === null && (input.mode !== 'web' || existing.status !== 'suspended' || input.values.status !== 'unverified'
        || existing.reportedOn || existing.endDate || !input.values.dosage)) {
        return { status: 400, value: { error: 'Controlla la data di inizio e lo stato della terapia.' } };
    }
    const plan = planTherapyStatusChange(
        { status: parseTherapyStatus(existing.status) ?? existing.status ?? '', endDate: existing.endDate ?? null },
        { status: input.values.status ?? undefined, endDate: input.values.endDate },
        input.occurredAt ?? new Date());
    if (!plan.ok) return plan.denial;
    const values = plan.endDate === undefined ? { ...input.values } : { ...input.values, endDate: plan.endDate };
    const startDate = values.startDate === undefined ? existing.startDate : values.startDate;
    const endDate = values.endDate === undefined ? existing.endDate : values.endDate;
    if (startDate?.getTime() !== existing.startDate?.getTime() || endDate?.getTime() !== existing.endDate?.getTime()) {
        const invalidPeriod = invalidTherapyPeriod(startDate, endDate, existing.reportedOn);
        if (invalidPeriod) return invalidPeriod;
    }
    if ((values.status ?? existing.status) === 'unverified' && endDate) return { status: 400, value: { error: 'Verifica la data di fine.' } };
    const changedFields = plan.endDate === undefined || input.changedFields.includes('endDate')
        ? [...input.changedFields] : [...input.changedFields, 'endDate'];

    if (values.status === 'active' && !startDate && !existing.reportedOn) {
        if (input.audit.actorType !== 'user' || !input.occurredAt || !input.audit.flags?.includes('auth:web')) {
            return { status: 400, value: { error: 'Conferma l’assunzione nella scheda della terapia.' } };
        }
        values.reportedOn = clinicalDayInRome(input.occurredAt);
        values.reportSource = 'clinician';
        changedFields.push('reportedOn', 'reportSource');
    }
    const changed = tx.update(therapies).set({ ...values, version: input.expectedVersion + 1 })
        .where(and(eq(therapies.id, input.therapyId), eq(therapies.patientId, existing.patientId),
            eq(therapies.version, input.expectedVersion))).run();
    if (changed.changes !== 1) throw new Error('Therapy update did not write exactly one row');
    const auditEventId = writeAuditEventInTransaction(tx, {
        eventType: input.values.deletedAt ? 'therapy.deleted' : 'therapy.updated', outcome: 'success', occurredAt: input.occurredAt,
        archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
        subjectType: 'therapy', subjectRef: input.therapyId,
        sourceSurface: input.audit.sourceSurface, agentProvenance: input.audit.agentProvenance, requestId: input.audit.requestId,
        redactedMetadata: { changedFields,
            resourceVersion: input.expectedVersion + 1, flags: input.audit.flags },
    });
    return { status: 200, value: { success: true }, auditEventId };
}

export function updateTherapyOperation(input: TherapyUpdateInput): Result {
    return dbServer.transaction((tx) => updateTherapyOperationInTransaction(tx, input), { behavior: 'immediate' });
}
