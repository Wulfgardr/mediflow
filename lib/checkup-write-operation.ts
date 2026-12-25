import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import type { NetworkPatientCommitGuard } from './network-patient-commit-authority';
/* one ordinary checkup create/update authority; no generic clinical CRUD or headless path. */
import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { dbServer } from './db-server';
import { activePatients } from './patient-lifecycle';
import { writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { checkups, patients, patientsToAmbulatories } from './schema';
import { buildVersionConflictPayload } from './version-concurrency';
import { isCheckupTransitionAllowed, statusTransitionDenial } from './clinical-status-transitions';
import { parseCheckupStatus } from './status-normalization';

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type Mode = 'web' | 'network';
type Result = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409; value: Record<string, unknown> };
export type CheckupCreateInput = {
    patientId: string; checkupId: string; values: typeof checkups.$inferInsert; changedFields: string[];
    mode: Mode; scopeAmbulatoryId?: string; audit: RequiredAuditContext; authorizeCommit?: NetworkPatientCommitGuard;
};
type UpdateInput = {
    patientId?: string; checkupId: string; expectedVersion: number; request?: Request;
    values: Partial<typeof checkups.$inferInsert>; changedFields: string[];
    mode: Mode; scopeAmbulatoryId?: string; audit: RequiredAuditContext; authorizeCommit?: NetworkPatientCommitGuard;
};

function networkScopeContains(tx: Tx, patientId: string, ambulatoryId: string): boolean {
    return Boolean(tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories).where(and(eq(patientsToAmbulatories.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, ambulatoryId))).get());
}

function activeParentExists(tx: Tx, patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients())).get());
}

function createdContent({ patientId, title, date, notes, status, source, deletedAt }: typeof checkups.$inferInsert) {
    return [patientId, title, Math.floor(date.getTime() / 1000), notes, status, source, deletedAt];
}

/* IMMEDIATE serializes the admission, row insert and required audit. */
export function createCheckupOperation(input: CheckupCreateInput): Result {
    return dbServer.transaction((tx) => createCheckupOperationInTransaction(tx, input), { behavior: 'immediate' });
}

export function createCheckupOperationInTransaction(tx: Tx, input: CheckupCreateInput): Result {
    const denial = input.authorizeCommit?.(tx);
    if (denial) return denial;
    const refused = input.mode === 'web' ? rejectLockedFieldWrite('checkups', input.values) : null;
    if (refused) return refused;
    const admitted = input.mode === 'network'
        ? networkScopeContains(tx, input.patientId, input.scopeAmbulatoryId!)
            && activeParentExists(tx, input.patientId)
        : activeParentExists(tx, input.patientId);
    if (!admitted) return { status: 404, value: { error: input.mode === 'network' ? 'Not found' : 'Patient not found' } };

    const existing = tx.select().from(checkups).where(eq(checkups.id, input.checkupId)).get();
    if (existing) return input.mode === 'network' && isDeepStrictEqual(createdContent(existing), createdContent(input.values))
        ? { status: 200, value: { id: existing.id, version: existing.version, idempotent: true } }
        : { status: 409, value: { error: 'Checkup already exists' } };

    const inserted = tx.insert(checkups).values({ ...input.values, id: input.checkupId,
        patientId: input.patientId, version: 1 }).run();
    if (inserted.changes !== 1) throw new Error('Checkup create did not write exactly one row');
    writeAuditEventInTransaction(tx, {
        eventType: 'checkup.created', outcome: 'success',
        archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
        subjectType: 'checkup', subjectRef: input.checkupId,
        sourceSurface: input.audit.sourceSurface, agentProvenance: input.audit.agentProvenance, requestId: input.audit.requestId,
        redactedMetadata: { changedFields: input.changedFields, resourceVersion: 1, flags: input.audit.flags },
    });
    return { status: 201, value: { id: input.checkupId, version: 1 } };
}

/* a matched UPDATE IGNORE is an integrity fault, not an optimistic 409. */
export function updateCheckupOperation(input: UpdateInput): Result {
    return dbServer.transaction((tx): Result => {
        const denial = input.authorizeCommit?.(tx);
        if (denial) return denial;
        const refused = rejectUnreadFieldWrite('checkups', input.values, input.request, input.checkupId);
        if (refused) return refused;
        const existing = input.mode === 'network'
            ? tx.select({ checkup: checkups }).from(checkups)
                .innerJoin(patientsToAmbulatories, eq(checkups.patientId, patientsToAmbulatories.patientId))
                .where(and(eq(checkups.id, input.checkupId), eq(checkups.patientId, input.patientId!),
                    eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId!))).get()?.checkup
            : tx.select().from(checkups).where(eq(checkups.id, input.checkupId)).get();
        if (!existing) return { status: 404, value: { error: 'Not found' } };
        if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== input.expectedVersion || existing.version >= Number.MAX_SAFE_INTEGER) return { status: 409,
            value: buildVersionConflictPayload('checkup', input.expectedVersion, input.checkupId, existing) as unknown as Record<string, unknown> };
        // Gli alias salvati (done, canceled) valgono come il loro stato canonico.
        const savedStatus = parseCheckupStatus(existing.status) ?? existing.status ?? '';
        if (typeof input.values.status === 'string' && !isCheckupTransitionAllowed(savedStatus, input.values.status)) {
            return statusTransitionDenial('checkup', savedStatus, input.values.status);
        }

        const changed = tx.update(checkups).set({ ...input.values, version: input.expectedVersion + 1 })
            .where(and(eq(checkups.id, input.checkupId), eq(checkups.patientId, existing.patientId),
                eq(checkups.version, input.expectedVersion))).run();
        if (changed.changes !== 1) throw new Error('Checkup update did not write exactly one row');
        writeAuditEventInTransaction(tx, {
            eventType: input.values.deletedAt ? 'checkup.deleted' : 'checkup.updated', outcome: 'success',
            archiveGeneration: input.audit.archiveGeneration, actorType: input.audit.actorType, actorRef: input.audit.actorRef,
            subjectType: 'checkup', subjectRef: input.checkupId,
            sourceSurface: input.audit.sourceSurface, requestId: input.audit.requestId,
            redactedMetadata: { changedFields: input.changedFields,
                resourceVersion: input.expectedVersion + 1, flags: input.audit.flags },
        });
        return { status: 200, value: { success: true } };
    }, { behavior: 'immediate' });
}
