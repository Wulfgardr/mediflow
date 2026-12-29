import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import { readDiaryState } from './diary-state';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
/* one ordinary diary create/update authority; no headless receipt or generic CRUD path. */
import { and, desc, eq, TransactionRollbackError } from 'drizzle-orm';
import { dbServer } from './db-server';
import { buildVersionConflictPayload } from './version-concurrency';
import { activePatients } from './patient-lifecycle';
import { parseRedactedMetadata, writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { createCheckupOperationInTransaction, type CheckupCreateInput } from './checkup-write-operation';
import { auditEvents, entries, entryRevisions, patients, patientsToAmbulatories, users } from './schema';
import { sealPreviousDiaryText } from './diary-revision-legacy-write';
import { LEGACY_REVISION_MESSAGE, LEGACY_REVISION_REQUIRED, type LegacyRevisionProtection } from './diary-revision-envelope';
import { retiredDossierEntry } from './dossier-acquisition-journal';
import type { NetworkPatientCommitGuard } from './network-patient-commit-authority';

type EntryAuthority = {
    changedFields: string[];
    mode: 'web' | 'network';
    scopeAmbulatoryId?: string;
    audit: RequiredAuditContext;
    authorizeCommit?: NetworkPatientCommitGuard;
};
type CreateInput = EntryAuthority & { expectedDiaryState?: string | undefined; patientId: string; id: string; values: typeof entries.$inferInsert };
type UpdateInput = EntryAuthority & {
    patientId?: string; entryId: string; expectedVersion: number; legacyRevisionProtection?: LegacyRevisionProtection;
    request?: Request; values: Partial<typeof entries.$inferInsert>;
};

const protectedDecision = { status: 409, value: { code: 'DIAGNOSIS_DECISION_IMMUTABLE', error: 'La valutazione si può solo sostituire o revocare.' } } as const;
type Result = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409 | 412; value: Record<string, unknown> };
type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];

function networkScopeContains(tx: Tx, patientId: string, ambulatoryId: string): boolean {
    return Boolean(tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories)
        .where(and(eq(patientsToAmbulatories.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, ambulatoryId))).get());
}

function activeParent(tx: Tx, patientId: string) {
    return tx.select({ archived: patients.isArchived }).from(patients).where(and(eq(patients.id, patientId), activePatients())).get();
}

function createdContent({ patientId, type, title, date, content, setting, metadata, attachments }: typeof entries.$inferInsert) {
    return [patientId, type, title, Math.floor(date.getTime() / 1000), content, setting, metadata, attachments];
}

const isFollowUpFlag = (flag: string) => flag.startsWith('entry-create:follow-up:');

function createdFollowUpFlag(tx: Tx, id: string): string | undefined {
    const created = tx.select({ metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(
        eq(auditEvents.eventType, 'entry.created'), eq(auditEvents.subjectType, 'entry'), eq(auditEvents.subjectRef, id)))
        .orderBy(desc(auditEvents.occurredAt)).get();
    return parseRedactedMetadata(created?.metadata ?? null)?.flags?.find(isFollowUpFlag);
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

export function createEntryWithFollowUpOperation(input: CreateInput, followUp: CheckupCreateInput): Result {
    const flag = `entry-create:follow-up:${createHash('sha256').update(followUp.checkupId).digest('base64url')}`;
    const entry = { ...input, audit: { ...input.audit, flags: [...input.audit.flags, flag] } };
    try {
        return dbServer.transaction((tx): Result => {
            const visit = createEntryOperationInTransaction(tx, entry);
            if (visit.status >= 400) return visit;
            const checkup = createCheckupOperationInTransaction(tx, followUp);
            if (checkup.status !== visit.status) tx.rollback();
            return { status: visit.status, value: { ...visit.value, followUp: checkup.value } };
        }, { behavior: 'immediate' });
    } catch (error) {
        if (!(error instanceof TransactionRollbackError)) throw error;
        return { status: 409, value: { code: 'ENTRY_FOLLOW_UP_CONFLICT', error: 'Visit or follow-up already exists with different content' } };
    }
}

export function createEntryOperationInTransaction(tx: Tx, input: CreateInput): Result {
    const denial = input.authorizeCommit?.(tx);
    if (denial) return denial;
    if (input.id.startsWith('dx1.') || input.values.id.startsWith('dx1.')) return protectedDecision;
    if (input.values.type === 'scale' && (input.values.patientId !== input.patientId || input.values.id !== input.id)) {
        return { status: 409, value: { code: 'SCALE_IDEMPOTENCY_CONFLICT', error: 'Identificativo o paziente incoerente con la richiesta.' } };
    }
    if (input.mode === 'network' && !networkScopeContains(tx, input.patientId, input.scopeAmbulatoryId!)) {
        return { status: 404, value: { error: 'Not found',
            ...(input.values.type === 'scale' ? { code: 'SCALE_PATIENT_INACTIVE' } : {}) } };
    }
    const parent = activeParent(tx, input.patientId);
    if (input.values.type === 'scale' && parent?.archived !== false) {
        return { status: 409, value: { code: 'SCALE_PATIENT_INACTIVE',
            error: 'Paziente archiviato o rimosso. Punteggio non registrato.' } };
    }
    if (!parent) {
        return { status: 404, value: { error: input.mode === 'network' ? 'Not found' : 'Patient not found' } };
    }

    const existing = tx.select().from(entries).where(eq(entries.id, input.id)).get();
    if (existing) {
        if ((input.mode === 'network' || input.values.type === 'scale') && existing.deletedAt === null
            && isDeepStrictEqual(createdContent(existing), createdContent(input.values))
            && input.audit.flags.find(isFollowUpFlag) === createdFollowUpFlag(tx, existing.id)) {
            return { status: 200, value: { id: existing.id, version: existing.version, idempotent: true } };
        }
        return { status: 409, value: { ...(input.values.type === 'scale' ? { code: 'SCALE_IDEMPOTENCY_CONFLICT' } : {}), error: input.mode === 'network'
            ? 'Network diary create id already exists with different content' : 'Conflict' } };
    }

    if (input.expectedDiaryState && input.expectedDiaryState !== readDiaryState(tx, input.patientId).state) {
        return { status: 412, value: { code: 'DIARY_CHANGED', error: 'Il diario è cambiato. Rileggilo prima di registrare la nota.' } };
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
    return { status: 201, value: { id: input.id, version: 1 } };
}

/* matched UPDATE IGNORE is an integrity fault, not an optimistic conflict. */
export function updateEntryOperation(input: UpdateInput): Result {
    return dbServer.transaction((tx) => updateEntryOperationInTransaction(tx, input), { behavior: 'immediate' });
}

export function updateEntryOperationInTransaction(tx: Tx, input: UpdateInput): Result {
    const denial = input.authorizeCommit?.(tx) ?? rejectUnreadFieldWrite('entries', input.values, input.request, input.entryId);
    if (denial) return denial;
    if (input.entryId.startsWith('dx1.')) return protectedDecision;
    const existing = input.mode === 'network'
        ? tx.select({ entry: entries }).from(entries)
            .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
            .where(and(eq(entries.id, input.entryId), eq(entries.patientId, input.patientId!),
                eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId!))).get()?.entry
        : tx.select().from(entries)
            .where(eq(entries.id, input.entryId)).get();
    if (!existing) return { status: 404, value: { error: 'Not found' } };
    const parent = activeParent(tx, existing.patientId);
    if ((existing.type === 'scale' || input.values.type === 'scale') && parent?.archived !== false) {
        return { status: 409, value: { code: 'SCALE_PATIENT_INACTIVE',
            error: 'Paziente archiviato o rimosso. Nessuna nuova registrazione.' } };
    }
    if (!parent) return { status: 404, value: { error: 'Not found' } };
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
