import { rejectUnreadFieldWrite } from './locked-field-read-proof';
/* one ordinary diary create/update authority; no headless receipt or generic CRUD path. */
import { and, eq } from 'drizzle-orm';
import { dbServer } from './db-server';
import { buildVersionConflictPayload } from './version-concurrency';
import { activePatients } from './patient-lifecycle';
import { writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { entries, entryRevisions, patients, patientsToAmbulatories, users } from './schema';
import { sealPreviousDiaryText } from './diary-revision-legacy-write';
import { LEGACY_REVISION_MESSAGE, LEGACY_REVISION_REQUIRED, type LegacyRevisionProtection } from './diary-revision-envelope';
import { retiredDossierEntry } from './dossier-acquisition-journal';
import type { NetworkPatientCommitGuard } from './network-patient-commit-authority';

type CreateInput = {
    patientId: string;
    id: string;
    values: typeof entries.$inferInsert;
    changedFields: string[];
    mode: 'web' | 'v1' | 'network';
    scopeAmbulatoryId?: string;
    audit: RequiredAuditContext;
    authorizeCommit?: NetworkPatientCommitGuard;
};

type UpdateInput = {
    patientId?: string;
    entryId: string;
    expectedVersion: number;
    legacyRevisionProtection?: LegacyRevisionProtection;
    request?: Request;
    values: Partial<typeof entries.$inferInsert>;
    changedFields: string[];
    mode: 'web' | 'v1' | 'network';
    scopeAmbulatoryId?: string;
    audit: RequiredAuditContext;
    authorizeCommit?: NetworkPatientCommitGuard;
};

type Result = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409; value: Record<string, unknown> };
type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];

function networkScopeContains(tx: Tx, patientId: string, ambulatoryId: string): boolean {
    return Boolean(tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories)
        .where(and(eq(patientsToAmbulatories.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, ambulatoryId))).get());
}

function activeParentExists(tx: Tx, patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients())).get());
}

function activeScaleParentExists(tx: Tx, patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients(), eq(patients.isArchived, false))).get());
}

function sameEntryCreate(existing: typeof entries.$inferSelect, values: typeof entries.$inferInsert): boolean {
    return existing.patientId === values.patientId && existing.type === values.type
        && existing.title === values.title && existing.date.getTime() === Math.floor(values.date.getTime() / 1000) * 1000
        && existing.content === values.content && existing.setting === values.setting
        && existing.metadata === values.metadata && existing.attachments === values.attachments
        && existing.deletedAt === null;
}

export function entryOperator(tx: Tx, audit: RequiredAuditContext): string | null {
    if (audit.actorType !== 'user') return null;
    const operator = tx.select({ displayName: users.displayName, username: users.username }).from(users)
        .where(eq(users.id, audit.actorRef)).get();
    return operator?.displayName?.trim() || operator?.username || null;
}

function retainEntryRevision(
    tx: Tx, input: UpdateInput, existing: typeof entries.$inferSelect, eventId: string, correctedAt: Date,
    previous: { title: string; content: string } | undefined,
): void {
    if (!previous) return;
    const revision = tx.insert(entryRevisions).values({
        eventId, entryId: existing.id, version: existing.version, correctedAt,
        correctedBy: entryOperator(tx, input.audit), title: previous.title, content: previous.content,
    }).run();
    if (revision.changes !== 1) throw new Error('Entry revision did not write exactly one row');
}

/* IMMEDIATE acquires the writer lock before parent/scope and duplicate reads. */
export function createEntryOperation(input: CreateInput): Result {
    return dbServer.transaction((tx) => createEntryOperationInTransaction(tx, input), { behavior: 'immediate' });
}

export function createEntryOperationInTransaction(tx: Tx, input: CreateInput): Result {
    const denial = input.authorizeCommit?.(tx);
    if (denial) return denial;
    if (input.values.type === 'scale' && (input.values.patientId !== input.patientId || input.values.id !== input.id)) {
        return { status: 409, value: { code: 'SCALE_IDEMPOTENCY_CONFLICT', error: 'Identificativo o paziente incoerente con la richiesta.' } };
    }
    if (input.mode === 'network' && !networkScopeContains(tx, input.patientId, input.scopeAmbulatoryId!)) {
        return { status: 404, value: { error: 'Not found',
            ...(input.values.type === 'scale' ? { code: 'SCALE_PATIENT_INACTIVE' } : {}) } };
    }
    if (input.values.type === 'scale' && !activeScaleParentExists(tx, input.patientId)) {
        return { status: 409, value: { code: 'SCALE_PATIENT_INACTIVE',
            error: 'Paziente archiviato o rimosso. Punteggio non registrato.' } };
    }
    if (!activeParentExists(tx, input.patientId)) {
        return { status: 404, value: { error: input.mode === 'network' ? 'Not found' : 'Patient not found' } };
    }

    const existing = tx.select().from(entries).where(eq(entries.id, input.id)).get();
    if (existing) {
        if ((input.mode === 'network' || input.values.type === 'scale') && sameEntryCreate(existing, input.values)) {
            return { status: 200, value: { id: existing.id, version: existing.version, idempotent: true } };
        }
        return { status: 409, value: { ...(input.values.type === 'scale' ? { code: 'SCALE_IDEMPOTENCY_CONFLICT' } : {}), error: input.mode === 'network'
            ? 'Network diary create id already exists with different content' : 'Conflict' } };
    }

    const recordedBy = entryOperator(tx, input.audit);
    const inserted = tx.insert(entries).values({ ...input.values, recordedBy }).run();
    if (inserted.changes !== 1) throw new Error('Entry create did not write exactly one row');
    writeAuditEventInTransaction(tx, {
        eventType: 'entry.created', outcome: 'success',
        archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
        subjectType: 'entry', subjectRef: input.id,
        sourceSurface: input.audit.sourceSurface, agentProvenance: input.audit.agentProvenance, requestId: input.audit.requestId,
        redactedMetadata: { changedFields: input.changedFields, resourceVersion: 1, flags: input.audit.flags },
    });
    return { status: 201, value: input.mode === 'web' ? { id: input.id, version: 1 }
        : input.mode === 'v1' ? { id: input.id } : { id: input.id, version: 1 } };
}

/* matched UPDATE IGNORE is an integrity fault, not an optimistic conflict. */
export function updateEntryOperation(input: UpdateInput): Result {
    return dbServer.transaction((tx) => updateEntryOperationInTransaction(tx, input), { behavior: 'immediate' });
}

export function updateEntryOperationInTransaction(tx: Tx, input: UpdateInput): Result {
    const denial = input.authorizeCommit?.(tx) ?? rejectUnreadFieldWrite('entries', input.values, input.request, input.entryId);
    if (denial) return denial;
    const existing = input.mode === 'network'
        ? tx.select({ entry: entries }).from(entries)
            .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
            .where(and(eq(entries.id, input.entryId), eq(entries.patientId, input.patientId!),
                eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId!))).get()?.entry
        : tx.select().from(entries)
            .where(input.mode === 'v1'
                ? and(eq(entries.id, input.entryId), eq(entries.patientId, input.patientId!))
                : eq(entries.id, input.entryId)).get();
    if (!existing) return { status: 404, value: { error: 'Not found' } };
    if ((existing.type === 'scale' || input.values.type === 'scale')
        && !activeScaleParentExists(tx, existing.patientId)) {
        return { status: 409, value: { code: 'SCALE_PATIENT_INACTIVE',
            error: 'Paziente archiviato o rimosso. Nessuna nuova registrazione.' } };
    }
    if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
    if (existing.version !== input.expectedVersion) {
        return { status: 409, value: buildVersionConflictPayload(
            'entry', input.expectedVersion, input.entryId, existing) as unknown as Record<string, unknown> };
    }
    if (existing.deletedAt && input.values.deletedAt === null && retiredDossierEntry(tx, existing.patientId, existing.id)) {
        return { status: 409, value: { code: 'DOSSIER_ACQUISITION_WITHDRAWN', error: 'Voce ritirata dal Dossier.' } };
    }
    let previous: { title: string; content: string } | undefined;
    const titleChanged = input.values.title !== undefined && input.values.title !== existing.title;
    const contentChanged = input.values.content !== undefined && input.values.content !== existing.content;
    if (existing.type !== 'scale' && (titleChanged || contentChanged)) {
        const protectedText = sealPreviousDiaryText({
            patientId: existing.patientId, entryId: existing.id, version: existing.version,
        }, existing, input.legacyRevisionProtection);
        if (!protectedText) {
            return { status: 409, value: { code: LEGACY_REVISION_REQUIRED, error: LEGACY_REVISION_MESSAGE } };
        }
        previous = protectedText;
    }
    const correctedAt = new Date();
    const changed = tx.update(entries).set({ ...input.values, version: input.expectedVersion + 1 })
        .where(and(eq(entries.id, input.entryId), eq(entries.patientId, existing.patientId),
            eq(entries.version, input.expectedVersion))).run();
    if (changed.changes !== 1) throw new Error('Entry update did not write exactly one row');
    const auditEventId = writeAuditEventInTransaction(tx, {
        occurredAt: correctedAt,
        eventType: input.values.deletedAt ? 'entry.deleted' : 'entry.updated', outcome: 'success',
        archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
        subjectType: 'entry', subjectRef: input.entryId,
        sourceSurface: input.audit.sourceSurface, agentProvenance: input.audit.agentProvenance, requestId: input.audit.requestId,
        redactedMetadata: { changedFields: input.changedFields,
            resourceVersion: input.expectedVersion + 1, flags: input.audit.flags },
    });
    retainEntryRevision(tx, input, existing, auditEventId, correctedAt, previous);
    return { status: 200, value: { success: true } };
}
