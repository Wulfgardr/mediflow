import { parseTherapyStatus } from './status-normalization';
import { compareTherapies, completeness } from './domain/documents/therapy-evidence';
import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import { createHash } from 'node:crypto';
import { normalizeObservationCreateInput } from './api-v1-clinical-write-normalization';
import { z } from 'zod';
import { parseJsonContent } from './closed-object-schema';
import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { dbServer } from './db-server';
import { agentCassettes, patients, auditEvents, therapies, observations, servicePrescriptions, ambulatories, patientsToAmbulatories, patientRetiredIds, entries } from './schema';
import { activePatients } from './patient-lifecycle';
import { findPatientNamesakes, hasPatientIdentifierConflict } from './patient-identifier-conflict';
import { formatPatientNamePart, birthDateMatchesTaxCode, birthError, identifierError, PATIENT_NAMESAKE_REVIEW, seenChart } from './patient-identity';
import { createAgentMandateStore } from './agent-mandate-store';
import { AGENT_CASSETTE_COMPLETE, agentCassetteEvent, agentCassetteReviewStatus, readAgentCassette, readDepositedCassette } from './agent-cassette-store';
import { superseded, visitDiscarded } from './agent-cassette-queue';
import { cassetteItems } from './agent-cassette-contract';
import { applicationProof, agentApplicationSchema, agentItemDecisionSchema, agentProfileFields, isProfileKind, agentVisitDiscardSchema, reviewedAgentApplicationSchema, type AgentApplication, type AgentApplicationReceipt,
    type AgentItemDecisionReceipt, type AgentVisitDecisionState, type AgentVisitDiscardReceipt } from './agent-visit-application-contract';
import type { AgentCassette } from './agent-cassette-contract';
import { createEntryOperationInTransaction } from './entry-write-operation';
import { createTherapyOperationInTransaction, updateTherapyOperationInTransaction } from './therapy-write-operation';
import { createObservationOperationInTransaction } from './observation-write-operation';
import { createCheckupOperationInTransaction } from './checkup-write-operation';
import { createWebAttachmentInTransaction } from './attachment-web-create';
import { createHostServicePrescriptionInTransaction, createHostServicePrescriptionItemInTransaction } from './service-prescription-write';
import { identityFields, updatePatientOperationInTransaction } from './patient-update-operation';
import { PATIENT_PROFILE_UPDATE_OPERATION } from './patient-profile-update-contract';
import { writeAuditEventInTransaction, type AuditRedactedMetadata, type RequiredAuditContext } from './security/audit';
import { archiveGenerationForSession, currentArchiveGeneration } from './security/archive-session-generation';
import type { ServerSession } from './security/server-session';
import { confirmationDigest, verifyVisitConfirmationProof, type VisitConfirmationChallenge } from './agent-visit-confirmation-proof';
import type { AgentVisitOutcome, VisitConfirmationProof } from './agent-visit-confirmation-contract';

const confirmationAuditFlag = 'confirmation:codex-macos', alreadyInRecordFlag = 'already_in_record', writtenFlag = 'written';
type Transaction = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type NativeConfirmation = { challenge: VisitConfirmationChallenge; proof: VisitConfirmationProof; assertLive(): void };

export function agentConfirmationPatientState(patientId: string, expectedVersion: number): string {
    const patient = dbServer.select({ id: patients.id, version: patients.version, archived: patients.isArchived })
        .from(patients).where(and(eq(patients.id, patientId), activePatients())).get();
    if (!patient || patient.archived || patient.version !== expectedVersion) throw new AgentApplicationDenied(409);
    const rows = [therapies, observations, servicePrescriptions].map(table =>
        dbServer.select({ id: table.id, version: table.version }).from(table).where(eq(table.patientId, patientId)).orderBy(table.id).all());
    return confirmationDigest(JSON.stringify([patient, rows]));
}

export function agentConfirmationFiscalCode(patientId: string): string {
    const patient = dbServer.select({ taxCode: patients.taxCode }).from(patients).where(and(eq(patients.id, patientId), activePatients())).get();
    const fiscalCode = patient?.taxCode.trim().toUpperCase();
    if (!fiscalCode || !/^[A-Z0-9]{16}$/u.test(fiscalCode)) throw new AgentApplicationDenied(409);
    return fiscalCode;
}

export class AgentApplicationDenied extends Error {
    constructor(readonly status: 403 | 404 | 409 | 412, readonly refusal?: Readonly<{ code: string; error?: string; status?: 'unverified'; field?: string; namesakes?: ReturnType<typeof findPatientNamesakes> }>) { super('AGENT_APPLICATION_DENIED'); }
}
function admitInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new AgentApplicationDenied(409);
    return parsed.data;
}
const depositEvents = (visitId: string) => and(eq(auditEvents.requestId, visitId), eq(auditEvents.outcome, 'success'), eq(auditEvents.sourceSurface, 'agent'),
    eq(auditEvents.mandateRef, dbServer.select({ ref: agentCassettes.mandateRef }).from(agentCassettes).where(eq(agentCassettes.id, visitId))));
function itemEventIds(eventType: 'agent.item.applied' | 'agent.item.discarded', visitId: string, flag?: string): string[] {
    return [...new Set(dbServer.select({ id: auditEvents.subjectRef, metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(eq(auditEvents.eventType, eventType), depositEvents(visitId))).all()
        .flatMap(row => row.id && (!flag || JSON.parse(row.metadata ?? '{}').flags?.includes(flag)) ? [row.id] : []))];
}
const eventVersion = sql<number>`coalesce(json_extract(${auditEvents.redactedMetadata}, '$.resourceVersion'), 0)`;
export const agentAppliedItemIds = (visitId: string) => itemEventIds('agent.item.applied', visitId);
export const agentDiscardedItemIds = (visitId: string) => itemEventIds('agent.item.discarded', visitId);
export const agentCorrectedItemIds = (visitId: string) => itemEventIds('agent.item.applied', visitId, 'corrected');
const visitApplications = (visitId: string) => dbServer.select({ eventId: auditEvents.eventId, request: auditEvents.requestId, metadata: auditEvents.redactedMetadata, version: eventVersion,
    applicationDigest: sql<string | null>`json_extract(${auditEvents.redactedMetadata}, '$.reasonCode')` }).from(auditEvents).innerJoin(agentCassettes, and(eq(agentCassettes.id, auditEvents.subjectRef), eq(agentCassettes.mandateRef, auditEvents.mandateRef),
        eq(agentCassettes.actorRef, sql`+${auditEvents.actorRef}`), eq(agentCassettes.agentRef, auditEvents.proposerRef)))
    .where(and(eq(agentCassettes.id, visitId), eq(auditEvents.eventType, 'agent.visit.applied'), eq(auditEvents.subjectType, 'agent_operation'),
        eq(auditEvents.sourceSurface, 'agent'), eq(auditEvents.outcome, 'success'))).all();
type ApplicationEvent = ReturnType<typeof visitApplications>[number];
function provenApplications(rows: ApplicationEvent[]) {
    const requests = Map.groupBy(rows, row => row.request), digests = Map.groupBy(rows, row => row.applicationDigest);
    return rows.filter(row => requests.get(row.request)?.length === 1 && digests.get(row.applicationDigest)?.length === 1);
}
function storedApplicationProof({ eventId, metadata }: ApplicationEvent) {
    const { reasonCode, counts, resourceVersion } = JSON.parse(metadata ?? '{}');
    return applicationProof.safeParse({ eventId, itemCount: counts, applicationDigest: reasonCode, patientVersion: resourceVersion }).data;
}
const identifierEdits = z.array(z.object({ version: z.number().int().positive(), previous: z.object({ type: z.string(), value: z.string() }) }));
function visitRegistration(visitId: string, restored = false): { recipientIds: string[]; recipientCheck?: number; recipientCodeKept?: boolean } {
    const updated = dbServer.select({ id: auditEvents.subjectRef, version: eventVersion, event: auditEvents.eventType }).from(auditEvents).where(and(or(eq(auditEvents.eventType, 'patient.updated'),
        and(eq(auditEvents.eventType, 'patient.created'), eq(auditEvents.subjectRef, visitId))), eq(auditEvents.subjectType, 'patient'), depositEvents(visitId))).all();
    const automatic = visitApplications(visitId).filter(row => JSON.parse(row.metadata ?? '{}').flags?.includes('automatic'));
    const ids = [...updated.map(row => row.id), ...automatic.map(row => row.request?.match(/^automatic:(.+)$/u)?.[1])];
    const recipientIds = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    const [id] = recipientIds;
    if (restored || !id || recipientIds.length !== 1) return { recipientIds };
    const seen = Math.max(0, ...updated.map(row => row.version), ...automatic.filter(row => row.request === 'automatic:' + id).map(row => row.version));
    const current = dbServer.select({ version: patients.version, taxCode: patients.taxCode, type: patients.identifierType, history: patients.identifierHistory })
        .from(patients).where(and(eq(patients.id, id), activePatients())).get();
    if (!current || seen === current.version) return { recipientIds };
    const later = dbServer.select({ version: eventVersion, event: auditEvents.eventType, surface: auditEvents.sourceSurface, metadata: auditEvents.redactedMetadata }).from(auditEvents)
        .where(and(eq(auditEvents.outcome, 'success'), gt(eventVersion, seen), or(and(eq(auditEvents.subjectType, 'patient'), eq(auditEvents.subjectRef, id)),
            and(eq(auditEvents.subjectType, 'entry'), eq(auditEvents.eventType, 'visit.committed'),
                inArray(auditEvents.subjectRef, dbServer.select({ id: entries.id }).from(entries).where(eq(entries.patientId, id))))))).orderBy(eventVersion).all();
    const complete = seen > 0 && later.length === current.version - seen && later.every((row, i) => row.version === seen + i + 1);
    let firstChange: number | undefined;
    const changes = later.flatMap(row => {
        const metadata: AuditRedactedMetadata = JSON.parse(row.metadata ?? '{}');
        if (metadata.flags?.includes('identifier-history:' + row.version)) firstChange ??= row.version;
        const tracked = ['visit.committed', 'patient.deleted', 'patient.restored'].includes(row.event)
            || row.event === 'patient.updated' && (row.surface === 'agent' || metadata.flags?.includes('identity-unchanged'));
        return metadata.changedFields ?? (tracked ? [] : ['unknown']);
    });
    const known = complete && !changes.includes('unknown');
    if (known && !identityFields.some(field => changes.includes(field))) return { recipientIds };
    const check = { recipientIds, recipientCheck: current.version };
    const created = updated.some(row => row.event === 'patient.created');
    const history = parseJsonContent(current.history);
    const edits = identifierEdits.safeParse(history.ok && history.value);
    const original = edits.data?.find(edit => edit.version > seen);
    const consistent = edits.success && original?.version === firstChange;
    if (consistent && (original?.previous.type ?? current.type) === 'none') return check;
    const kept = known && consistent && (!original || original.previous.type === current.type && original.previous.value === current.taxCode);
    return !created && kept ? check : { ...check, recipientCodeKept: kept };
}
function requireRegisteredRecipient({ visitId, patientId, recipientCheckedAt }: { visitId: string; patientId: string; recipientCheckedAt?: number | undefined }): void {
    const { recipientIds, recipientCheck, recipientCodeKept } = visitRegistration(visitId);
    if (recipientCodeKept === false || recipientCheck !== recipientCheckedAt || recipientIds.some(id => id !== patientId)
        || (!recipientIds.length && agentAppliedItemIds(visitId).length)) throw new AgentApplicationDenied(409);
}
export function incomingVisitDecisions(id: string) {
    const appliedItemIds = agentAppliedItemIds(id);
    const restored = dbServer.select({ id: agentCassettes.id }).from(agentCassettes)
        .where(and(eq(agentCassettes.id, id), ne(agentCassettes.archiveGeneration, currentArchiveGeneration()))).get();
    return { appliedItemIds, discardedItemIds: agentDiscardedItemIds(id), correctedItemIds: agentCorrectedItemIds(id),
        applications: provenApplications(visitApplications(id)).flatMap(row => storedApplicationProof(row) ?? []),
        ...((restored || appliedItemIds.length) && visitRegistration(id, Boolean(restored))) };
}
function ownedCassette(session: ServerSession, visitId: string, revision: number) {
    if (session.role !== 'admin' || session.authChannel !== 'web' || session.expiresAt <= Date.now()) throw new AgentApplicationDenied(403);
    const generation = archiveGenerationForSession(session);
    if (!generation || generation !== currentArchiveGeneration()) throw new AgentApplicationDenied(403);
    const cassette = readAgentCassette(dbServer.$client, visitId, session.userId);
    if (!cassette || cassette.revision !== revision) throw new AgentApplicationDenied(409);
    if (generation !== cassette.archiveGeneration) throw new AgentApplicationDenied(403);
    return { cassette, generation };
}

function admittedCassette(session: ServerSession, visitId: string, revision: number) {
    const owned = ownedCassette(session, visitId, revision);
    const { cassette } = owned;
    if (cassette.status !== 'closed' || agentCassetteEvent(dbServer.$client, cassette, visitDiscarded)) throw new AgentApplicationDenied(409);
    const status = agentCassetteReviewStatus(dbServer.$client, cassette);
    if (status.reviewBlock) throw new AgentApplicationDenied(403);
    return { ...owned, agentDisconnected: status.agentDisconnected };
}

function decisionAudit(session: ServerSession, cassette: AgentCassette, archiveGeneration: string, flags: string[]) {
    return { actorType: 'user', actorRef: session.userId, sourceSurface: 'agent', archiveGeneration, requestId: cassette.id, flags,
        agentProvenance: { proposerRef: cassette.agentRef, mandateRef: cassette.mandateRef, modelProvider: cassette.modelProvider } } as const;
}
type DecisionAudit = ReturnType<typeof decisionAudit>;

const decisionFlags = { keep: 'kept', correct: 'corrected', discard: 'discarded' } as const;
type AgentItemWrite = { request: Request; session: ServerSession; patientId: string; audit: DecisionAudit; visitItemIds: string[]; proposed: Extract<AgentApplication['items'][number], { kind: 'therapy' }>['values'][] };
const lockedTables: Partial<Record<AgentApplication['items'][number]['kind'], Parameters<typeof rejectLockedFieldWrite>[0]>> = {
    therapy: 'therapies', service: 'service_prescriptions', checkup: 'checkups' };
function admitAgentItemFields(item: AgentApplication['items'][number]): void {
    const table = lockedTables[item.kind];
    if (table && rejectLockedFieldWrite(table, item.values)) throw new AgentApplicationDenied(409);
}
function admitAgentPatient(tx: Transaction, write: AgentItemWrite, expectedVersion: number, items: readonly AgentApplication['items'][number][]): void {
    const patient = tx.select().from(patients).where(and(eq(patients.id, write.patientId), activePatients())).get();
    if (!patient || patient.isArchived) throw new AgentApplicationDenied(404);
    if (patient.version !== expectedVersion) throw new AgentApplicationDenied(409);
    for (const item of items) {
        if (item.kind === 'therapy' && compareVisitTherapy(tx, write, item).equivalent !== Boolean(item.inRecord)) throw new AgentApplicationDenied(412);
        const refused = isProfileKind(item.kind) ? rejectUnreadFieldWrite('patients', item.values, write.request, write.patientId) : null;
        if (refused) throw new AgentApplicationDenied(409, refused.value);
    }
}
function compareVisitTherapy(tx: Transaction, { patientId, visitItemIds, proposed }: AgentItemWrite, { values }: Extract<AgentApplication['items'][number], { kind: 'therapy' }>) {
    const status = parseTherapyStatus(values.status ?? 'active');
    if (!status) throw new AgentApplicationDenied(409);
    const rows = tx.select().from(therapies).where(and(eq(therapies.patientId, patientId), isNull(therapies.deletedAt))).all();
    return { status, ...compareTherapies(rows, { ...values, status, startDate: values.startDate ? new Date(values.startDate).toISOString() : '', endDate: null },
        [...rows.filter(row => visitItemIds.includes(row.id)), ...proposed]) };
}
function writeAgentItem(tx: Transaction, write: AgentItemWrite, item: AgentApplication['items'][number], version: number, single = false) {
    const { request, session, audit } = write, provenance = audit.agentProvenance, repeated = { version, flags: [...audit.flags, alreadyInRecordFlag] };
    const base = { id: item.id, patientId: write.patientId };
    let result: { status: number };
    switch (item.kind) {
        case 'note': case 'transcription':
            result = createEntryOperationInTransaction(tx, { ...base, values: { ...base, ...item.values, date: new Date(item.values.date), type: 'visit' },
                changedFields: ['title', 'content'], mode: 'web', audit }); break;
        case 'pdf':
            result = createWebAttachmentInTransaction(tx, request, session, { ...base, ...item.values, type: 'application/pdf' }, provenance); break;
        case 'therapy': {
            const { startDate, endDate, ...fields } = item.values;
            const { status, equivalent, target, changes, reason } = compareVisitTherapy(tx, write, item);
            if (reason || target && !single || target?.therapyId !== item.therapyTarget?.therapyId
                || target?.expectedVersion !== item.therapyTarget?.expectedVersion) throw new AgentApplicationDenied(409);
            if (equivalent) return repeated;
            if (target) {
                const values = status === 'completed' && endDate ? { ...changes, endDate: new Date(endDate) } : changes;
                result = updateTherapyOperationInTransaction(tx, { ...target, patientId: base.patientId, request: write.request,
                    values, changedFields: Object.keys(values), mode: 'web', audit });
            } else {
                result = createTherapyOperationInTransaction(tx, { patientId: base.patientId, therapyId: item.id,
                    values: { ...base, ...fields, status, startDate: startDate ? new Date(startDate) : null, endDate: endDate ? new Date(endDate) : null },
                    changedFields: Object.keys(item.values), mode: 'web', audit });
            }
            break;
        }
        case 'service': {
            const { lineItems, ...values } = item.values;
            const context = { request, session, agentProvenance: provenance };
            result = createHostServicePrescriptionInTransaction(tx, context, { ...base, ...values });
            if (result.status !== 201) throw new AgentApplicationDenied(409);
            const lines = lineItems.length ? lineItems : [{ serviceName: values.serviceName, serviceCode: values.serviceCode, codeSystem: values.codeSystem }];
            for (const [index, line] of lines.entries()) {
                const created = createHostServicePrescriptionItemInTransaction(tx, context, { id: item.id + '-item-' + (index + 1),
                    prescriptionId: item.id, ordinal: index + 1, status: values.status, category: values.category,
                    scheduledAt: values.scheduledAt, performedAt: values.performedAt, reportReceivedAt: values.reportReceivedAt, ...line });
                if (created.status !== 201) throw new AgentApplicationDenied(409);
            }
            break;
        }
        case 'observation': {
            const normalized = normalizeObservationCreateInput(item.values, base);
            if (!normalized.ok) throw new AgentApplicationDenied(409);
            result = createObservationOperationInTransaction(tx, { patientId: base.patientId, observationId: item.id, values: normalized.values,
                changedFields: Object.keys(item.values), mode: 'web', audit }); break;
        }
        case 'checkup':
            result = createCheckupOperationInTransaction(tx, { patientId: base.patientId, checkupId: item.id, mode: 'web', audit,
                values: { ...base, title: item.values.title, date: new Date(item.values.date), notes: item.values.notes, status: 'pending', source: 'ai_suggestion' },
                changedFields: Object.keys(item.values) }); break;
        case 'allergy': case 'diagnosis': case 'exemption':
            if (!Object.keys(item.values).length) {
                if (tx.select().from(patients).where(and(eq(patients.id, base.patientId), activePatients())).get()?.[agentProfileFields[item.kind]]) return repeated;
                throw new AgentApplicationDenied(409);
            }
            return { version: updateProfile(tx, base.patientId, version, audit, item.values), flags: [...audit.flags, writtenFlag] };
    }
    if (result.status !== 200 && result.status !== 201) throw new AgentApplicationDenied(409);
    return { version, flags: [...audit.flags, writtenFlag] };
}
function updateProfile(tx: Transaction, patientId: string, version: number, audit: RequiredAuditContext, values: Parameters<typeof updatePatientOperationInTransaction>[1]['values'] = {}): number {
    const result = updatePatientOperationInTransaction(tx, { operationId: PATIENT_PROFILE_UPDATE_OPERATION.id, contractVersion: PATIENT_PROFILE_UPDATE_OPERATION.version,
        patientId, expectedVersion: version, values, setPrimaryAmbulatory: false, audit });
    if (result.status !== 200) throw new AgentApplicationDenied(409);
    return version + 1;
}
export const applyAgentVisit = (request: Request, session: ServerSession, value: unknown, selectedAmbulatoryId?: string | null) =>
    commitAgentVisit(request, session, value, undefined, selectedAmbulatoryId);
export const applyConfirmedAgentVisit = (request: Request, session: ServerSession, value: unknown, confirmation: NativeConfirmation) =>
    commitAgentVisit(request, session, value, confirmation);

function commitAgentVisit(request: Request, session: ServerSession, value: unknown, confirmation?: NativeConfirmation, selectedAmbulatoryId?: string | null): AgentApplicationReceipt {
    const input = admitInput(reviewedAgentApplicationSchema, value);
    if (confirmation) admitInput(agentApplicationSchema, value);
    for (const item of input.items) admitAgentItemFields(item);
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return dbServer.transaction(tx => {
        const { cassette, generation, agentDisconnected } = admittedCassette(session, input.visitId, input.cassetteRevision);
        const confirmationFlags: string[] = [];
        let receiptRequestId = input.applicationId ? 'group:' + input.applicationId : input.phase + ':' + input.patientId;
        if (confirmation) {
            if (agentDisconnected) throw new AgentApplicationDenied(403);
            confirmation.assertLive();
            createAgentMandateStore(dbServer.$client).admit(cassette.mandateRef, 'visita.chiudi');
            const { challenge, proof } = confirmation;
            const binding = challenge.binding;
            const policy = verifyVisitConfirmationProof(challenge, proof, input, Date.now());
            if (!policy || generation !== binding.archiveGeneration
                || session.userId !== binding.actorRef || session.id !== binding.sessionId
                || cassette.agentRef !== binding.agentRef || cassette.mandateRef !== binding.mandateRef
                || agentConfirmationPatientState(input.patientId, input.expectedVersion) !== binding.patientState) throw new AgentApplicationDenied(403);
            receiptRequestId = binding.reference;
            confirmationFlags.push(confirmationAuditFlag, 'device:' + challenge.deviceRef, 'policy:' + policy,
                'revision:' + input.cassetteRevision, 'archive:' + confirmationDigest(generation), 'egress:' + (cassette.allowsClinicalEgress ? 'declared' : 'denied'));
        }
        const deposited = cassetteItems(cassette);
        const recorded = visitApplications(cassette.id), replay = recorded.find(row => row.request === receiptRequestId), sameInput = (row: typeof recorded[number]) => row.applicationDigest === fingerprint;
        const denied = new AgentApplicationDenied(409, recorded.find(sameInput) && { code: 'APPLICATION_UNVERIFIED', status: 'unverified' });
        if (replay !== provenApplications(recorded).find(sameInput) || input.applicationId && tx.select({ visitId: auditEvents.subjectRef }).from(auditEvents)
            .where(and(eq(auditEvents.eventType, 'agent.visit.applied'), eq(auditEvents.requestId, receiptRequestId)))
            .all().some(event => event.visitId !== cassette.id)) throw denied;
        const appliedIds = agentAppliedItemIds(cassette.id), discardedIds = agentDiscardedItemIds(cassette.id);
        const pending = deposited.filter(item => !appliedIds.includes(item.id) && !discardedIds.includes(item.id));
        const decisions = new Map(input.decisions?.map(({ itemId, decision }) => [itemId, decision]));
        const discards = [...decisions.keys()].filter(itemId => decisions.get(itemId) === 'discard');
        const candidates = replay ? deposited : pending, omitted = candidates.filter(item => discards.includes(item.id)), discardedItemCount = omitted.length;
        const receipt = (eventId: string, itemCount: number, patientVersion: number): AgentApplicationReceipt => ({ visitId: cassette.id, phase: input.phase, status: 'applied', applicationDigest: fingerprint, eventId, itemCount,
            patientVersion, ...(discardedItemCount && { discardedItemCount }), modelProvider: cassette.modelProvider, allowsClinicalEgress: Boolean(cassette.allowsClinicalEgress) });
        const selected = candidates.filter(item => input.items.some(prepared => prepared.id === item.id && prepared.kind === item.kind));
        const planned = [...input.items.map(item => item.id), ...discards, ...(input.deferredItemIds ?? [])], covered = new Set(planned);
        if (covered.size !== planned.length || selected.length !== input.items.length || discardedItemCount !== discards.length
            || !input.items.length && !appliedIds.length
            || !replay && (covered.size !== pending.length || pending.some(item => !covered.has(item.id)))) throw new AgentApplicationDenied(409);
        if (replay) {
            const proof = storedApplicationProof(replay);
            if (confirmation || proof?.itemCount !== selected.length || !selected.every(item => appliedIds.includes(item.id))
                || !omitted.every(item => discardedIds.includes(item.id))) throw denied;
            return receipt(proof.eventId, proof.itemCount, proof.patientVersion);
        }
        if (input.items.some(item => item.kind === 'observation')) throw new AgentApplicationDenied(409);
        requireRegisteredRecipient(input);
        const baseFlags = [input.phase, ...confirmationFlags], audit = decisionAudit(session, cassette, generation, baseFlags);
        if (input.newPatient) {
            const { taxCode, firstName, lastName, birthDate, birthYear = null, ambulatoryId, namesakes: declared = [] } = input.newPatient;
            const identifierType = taxCode ? 'cf' : 'none', birthDatePrecision = birthDate ? 'exact' : birthYear ? 'estimated' : 'unknown';
            const target = tx.select({ id: ambulatories.id }).from(ambulatories)
                .where(selectedAmbulatoryId ? eq(ambulatories.id, selectedAmbulatoryId) : eq(ambulatories.isDefault, true)).get();
            const id = input.patientId;
            if (selectedAmbulatoryId === undefined || target?.id !== ambulatoryId || id !== cassette.id || input.expectedVersion !== 1
                || appliedIds.length || discardedIds.length || !selected.some(item => item.kind === 'pdf' || item.kind === 'note' || item.kind === 'transcription') || identifierError(identifierType, taxCode)
                || birthError({ identifierType, birthDate, birthDatePrecision, birthYear })
                || (taxCode && birthDate && !birthDateMatchesTaxCode(taxCode, birthDate))
                || tx.select({ id: patientRetiredIds.id }).from(patientRetiredIds).where(eq(patientRetiredIds.id, id)).get()
                || tx.select({ id: patients.id }).from(patients).where(eq(patients.id, id)).get()
                || hasPatientIdentifierConflict(tx, { id, ambulatoryId, taxCode, identifierType })) throw new AgentApplicationDenied(409);
            const namesakes = findPatientNamesakes(tx, input.newPatient, ambulatoryId).filter(patient => !declared.includes(seenChart(patient)));
            if (namesakes.length) throw new AgentApplicationDenied(409, { ...PATIENT_NAMESAKE_REVIEW, namesakes });
            tx.insert(patients).values({ id, firstName: formatPatientNamePart(firstName), lastName: formatPatientNamePart(lastName),
                taxCode, identifierType, ambulatoryId,
                birthDate: birthDate ? new Date(birthDate) : null, birthDatePrecision, birthYear }).run();
            tx.insert(patientsToAmbulatories).values({ patientId: id, ambulatoryId }).run();
            writeAuditEventInTransaction(tx, { ...audit, eventType: 'patient.created', outcome: 'success', subjectType: 'patient', subjectRef: id,
                redactedMetadata: { flags: audit.flags, resourceVersion: 1 } });
        }
        const proposed = input.items.flatMap(item => item.kind === 'therapy' ? [item.values] : []);
        const write = { request, session, patientId: input.patientId, audit, visitItemIds: deposited.map(item => item.id), proposed };
        const rank = (item: typeof input.items[number]) => item.kind === 'therapy' ? completeness(item.values, proposed) : 0;
        admitAgentPatient(tx, write, input.expectedVersion, input.items);
        let version = input.expectedVersion;
        for (const item of input.items.toSorted((first, second) => rank(second) - rank(first))) {
            const decision = decisions.get(item.id);
            const flags = decision ? [...baseFlags, 'item', decisionFlags[decision]] : baseFlags;
            const written = writeAgentItem(tx, { ...write, audit: { ...audit, flags } }, item, version);
            version = written.version;
            recordAgentOperation(tx, 'agent.item.applied', audit, item.id, { flags: written.flags });
        }
        for (const item of omitted) recordAgentOperation(tx, 'agent.item.discarded', audit, item.id, { flags: [input.phase, 'item', 'discarded'] });
        if (input.items.length && version === input.expectedVersion) version = updateProfile(tx, input.patientId, version, audit);
        const applied = new Set([...appliedIds, ...selected.map(item => item.id)]);
        const flags = [...baseFlags];
        if (deposited.every(item => applied.has(item.id))) flags.push(AGENT_CASSETTE_COMPLETE);
        confirmation?.assertLive();
        const eventId = recordAgentOperation(tx, 'agent.visit.applied', { ...audit, requestId: receiptRequestId }, cassette.id,
            { reasonCode: fingerprint, resourceVersion: version, counts: input.items.length, flags });
        if (discardedIds.length || discardedItemCount) closeDecidedVisit(tx, cassette, audit);
        return receipt(eventId, input.items.length, version);
    }, { behavior: 'immediate' });
}

function visitDecisions(cassette: AgentCassette) {
    const applied = agentAppliedItemIds(cassette.id), discarded = agentDiscardedItemIds(cassette.id);
    const flagged = (flag: string) => itemEventIds('agent.item.applied', cassette.id, flag).length, registrate = flagged(writtenFlag), giaInScheda = flagged(alreadyInRecordFlag);
    const restano = cassetteItems(cassette).filter(item => !applied.includes(item.id) && !discarded.includes(item.id)).length;
    const stato = restano ? (applied.length + discarded.length ? 'parziale' : 'in_attesa') : (applied.length ? 'registrata' : 'scartata');
    return registrate + giaInScheda === applied.length ? { stato, registrate, giaInScheda, corrette: agentCorrectedItemIds(cassette.id).length, scartate: discarded.length, restano } as const
        : { stato } as const;
}

function visitDecisionState(cassette: AgentCassette): AgentVisitDecisionState {
    return ({ in_attesa: 'pending', parziale: 'partial', registrata: agentDiscardedItemIds(cassette.id).length ? 'decided' : 'applied', scartata: 'decided' } as const)[visitDecisions(cassette).stato];
}

const visitOfConfirmation = (reference: string) => dbServer.$client.prepare<[object], { visitId: string | null; stato: string | null }>(`
    SELECT id AS visitId, NULL AS stato FROM agent_cassettes WHERE id=@reference
    UNION ALL SELECT cassette.id, CASE WHEN event.event_type='agent.visit.confirmation.denied' THEN 'in_attesa' WHEN event.outcome='success' AND json_valid(event.redacted_metadata) AND json_type(event.redacted_metadata,'$.resourceVersion')='integer' AND event.redacted_metadata->>'$.resourceVersion'>0
        AND (SELECT count(DISTINCT value) FROM json_each(event.redacted_metadata,'$.flags') WHERE value IN (@confirmed,@complete,'revision:'||cassette.revision))=3 THEN 'registrata' ELSE 'da_verificare' END
    FROM audit_events AS event LEFT JOIN agent_cassettes AS cassette ON (cassette.id,cassette.mandate_ref,cassette.actor_ref,cassette.agent_ref)=(event.subject_ref,event.mandate_ref,event.actor_ref,event.proposer_ref)
    WHERE event.source_surface='agent' AND event.request_id=@reference AND event.event_type IN ('agent.visit.applied','agent.visit.confirmation.denied')`).all({ reference, confirmed: confirmationAuditFlag, complete: AGENT_CASSETTE_COMPLETE });

export function agentVisitOutcome(agent: { actorRef: string; agentRef: string; archiveGeneration: string }, reference: string): AgentVisitOutcome {
    const database = dbServer.$client, [source, ...others] = visitOfConfirmation(reference), cassette = readDepositedCassette(database, String(source?.visitId), agent);
    if (!cassette || others.length) return { stato: 'da_verificare' };
    const replacement = agentCassetteEvent(database, cassette, superseded);
    const outcome = replacement ? { stato: 'sostituita', da: replacement.relatedVisitId } as const
        : cassette.status === 'open' && !agentCassetteEvent(database, cassette, visitDiscarded) ? { stato: 'incompleta' } as const
        : visitDecisions(cassette);
    return [null, outcome.stato].some(stato => stato === source?.stato) ? outcome : { stato: 'da_verificare' };
}

function closeDecidedVisit(tx: Transaction, cassette: AgentCassette, audit: DecisionAudit): AgentVisitDecisionState {
    const state = visitDecisionState(cassette);
    if (state === 'pending' || state === 'partial') return state;
    const [recipient, ...others] = visitRegistration(cassette.id).recipientIds;
    if (state === 'applied' && (!recipient || others.length)) throw new AgentApplicationDenied(409);
    const { eventType, requestId, flag } = state === 'applied' ? { eventType: 'agent.visit.applied', requestId: 'item:' + recipient, flag: AGENT_CASSETTE_COMPLETE } as const
        : { eventType: 'agent.visit.decided', requestId: 'item:decided', flag: 'discarded' } as const;
    recordAgentOperation(tx, eventType, { ...audit, requestId }, cassette.id, { counts: cassetteItems(cassette).length, flags: ['item', flag] });
    return state;
}

export function decideAgentVisitItem(request: Request, session: ServerSession, value: unknown): AgentItemDecisionReceipt {
    const input = admitInput(agentItemDecisionSchema, value);
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    if (input.decision !== 'discard') admitAgentItemFields(input.item);
    const { itemId, kind } = input.decision === 'discard' ? input : { itemId: input.item.id, kind: input.item.kind };
    return dbServer.transaction(tx => {
        const { cassette, generation } = admittedCassette(session, input.visitId, input.cassetteRevision);
        const deposited = cassetteItems(cassette);
        if (deposited.find(item => item.id === itemId)?.kind !== kind) throw new AgentApplicationDenied(409);
        const decided = tx.select().from(auditEvents).where(and(eq(auditEvents.subjectRef, itemId), depositEvents(cassette.id),
            inArray(auditEvents.eventType, ['agent.item.applied', 'agent.item.discarded']))).all();
        if (decided.length) {
            const [prior] = decided;
            const metadata = decided.length === 1 && prior!.actorRef === session.userId && prior!.redactedMetadata ? JSON.parse(prior!.redactedMetadata) : null;
            if (metadata?.reasonCode !== fingerprint) throw new AgentApplicationDenied(409);
            return { visitId: cassette.id, itemId, decision: input.decision, status: 'decided', eventId: prior!.eventId,
                patientVersion: Number.isSafeInteger(metadata.resourceVersion) ? metadata.resourceVersion : null, visitState: visitDecisionState(cassette) };
        }
        const audit = decisionAudit(session, cassette, generation, ['item', decisionFlags[input.decision]]);
        let eventId: string, patientVersion: number | null = null;
        if (input.decision === 'discard') {
            eventId = recordAgentOperation(tx, 'agent.item.discarded', audit, itemId, { reasonCode: fingerprint, flags: audit.flags });
        } else {
            requireRegisteredRecipient(input);
            const write = { request, session, patientId: input.patientId, audit, visitItemIds: deposited.map(item => item.id), proposed: [] };
            admitAgentPatient(tx, write, input.expectedVersion, [input.item]);
            const { version, flags } = writeAgentItem(tx, write, input.item, input.expectedVersion, true);
            patientVersion = version === input.expectedVersion ? updateProfile(tx, input.patientId, version, audit) : version;
            eventId = recordAgentOperation(tx, 'agent.item.applied', audit, itemId, { reasonCode: fingerprint, resourceVersion: patientVersion, flags });
        }
        const visitState = closeDecidedVisit(tx, cassette, audit);
        return { visitId: cassette.id, itemId, decision: input.decision, status: 'decided', eventId, patientVersion, visitState };
    }, { behavior: 'immediate' });
}

function recordAgentOperation(tx: Transaction, eventType: Parameters<typeof writeAuditEventInTransaction>[1]['eventType'], audit: DecisionAudit, subjectRef: string,
    redactedMetadata: AuditRedactedMetadata): string {
    return writeAuditEventInTransaction(tx, { ...audit, eventType, outcome: 'success', subjectType: 'agent_operation', subjectRef, redactedMetadata });
}

export function discardAgentVisit(session: ServerSession, value: unknown): AgentVisitDiscardReceipt {
    const { visitId, cassetteRevision } = admitInput(agentVisitDiscardSchema, value);
    return dbServer.transaction(tx => {
        const { cassette, generation } = ownedCassette(session, visitId, cassetteRevision);
        const prior = agentCassetteEvent(dbServer.$client, cassette, visitDiscarded);
        if (prior) return { visitId, status: 'discarded', eventId: prior.eventId };

        const decided = new Set([...agentAppliedItemIds(visitId), ...agentDiscardedItemIds(visitId)]);
        const pending = cassetteItems(cassette).filter(item => !decided.has(item.id));
        if (!pending.length && cassette.status === 'closed') throw new AgentApplicationDenied(409);

        const flags = ['visit_discarded'], audit = decisionAudit(session, cassette, generation, flags);
        for (const item of pending) recordAgentOperation(tx, 'agent.item.discarded', audit, item.id, { flags: ['item', 'discarded', ...flags] });
        const eventId = recordAgentOperation(tx, 'agent.visit.discarded', audit, visitId, { counts: pending.length, flags });
        return { visitId, status: 'discarded', eventId };
    }, { behavior: 'immediate' });
}

export function recordDeniedAgentVisitConfirmation(input: { reference: string; visitId: string; revision: number;
    actorRef: string; agentRef: string; mandateRef: string; archiveGeneration: string; modelProvider: NonNullable<RequiredAuditContext['agentProvenance']>['modelProvider'] }, reasonCode: string): void {
    dbServer.transaction(tx => {
        if (currentArchiveGeneration() !== input.archiveGeneration) return;
        writeAuditEventInTransaction(tx, { eventType: 'agent.visit.confirmation.denied', outcome: 'denied', actorType: 'user',
            actorRef: input.actorRef, sourceSurface: 'agent', archiveGeneration: input.archiveGeneration,
            agentProvenance: { proposerRef: input.agentRef, mandateRef: input.mandateRef, modelProvider: input.modelProvider },
            subjectType: 'agent_operation', subjectRef: input.visitId, requestId: input.reference,
            redactedMetadata: { reasonCode, flags: ['review', confirmationAuditFlag, 'revision:' + input.revision] } });
    }, { behavior: 'immediate' });
}
