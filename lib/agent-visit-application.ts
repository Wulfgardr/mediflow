import { parseTherapyStatus } from './status-normalization';
import { compareTherapies } from './domain/documents/therapy-evidence';
import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import { createHash } from 'node:crypto';
import { normalizeObservationCreateInput } from './api-v1-clinical-write-normalization';
import { and, eq, inArray } from 'drizzle-orm';
import { dbServer } from './db-server';
import { agentCassettes, patients, auditEvents, therapies, observations, servicePrescriptions, ambulatories, patientsToAmbulatories, patientRetiredIds } from './schema';
import { activePatients } from './patient-lifecycle';
import { hasPatientIdentifierConflict } from './patient-identifier-conflict';
import { formatPatientNamePart, birthDateMatchesTaxCode, isValidItalianTaxCode } from './patient-identity';
import { createAgentMandateStore } from './agent-mandate-store';
import { AGENT_CASSETTE_COMPLETE, agentCassetteEvent, agentCassetteReviewStatus, readAgentCassette, readDepositedCassette } from './agent-cassette-store';
import { superseded, visitDiscarded } from './agent-cassette-queue';
import { cassetteItems } from './agent-cassette-contract';
import { agentApplicationSchema, agentItemDecisionSchema, agentVisitDiscardSchema, reviewedAgentApplicationSchema, type AgentApplication, type AgentApplicationReceipt,
    type AgentItemDecisionReceipt, type AgentVisitDecisionState, type AgentVisitDiscardReceipt } from './agent-visit-application-contract';
import type { AgentCassette } from './agent-cassette-contract';
import { createEntryOperationInTransaction } from './entry-write-operation';
import { createTherapyOperationInTransaction, updateTherapyOperationInTransaction } from './therapy-write-operation';
import { createObservationOperationInTransaction } from './observation-write-operation';
import { createCheckupOperationInTransaction } from './checkup-write-operation';
import { createWebAttachmentInTransaction } from './attachment-web-create';
import { createHostServicePrescriptionInTransaction, createHostServicePrescriptionItemInTransaction } from './service-prescription-write';
import { updatePatientOperationInTransaction } from './patient-update-operation';
import { PATIENT_PROFILE_UPDATE_OPERATION } from './patient-profile-update-contract';
import { writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { archiveGenerationForSession, currentArchiveGeneration } from './security/archive-session-generation';
import type { ServerSession } from './security/server-session';
import { confirmationDigest, verifyVisitConfirmationProof, type VisitConfirmationChallenge } from './agent-visit-confirmation-proof';
import type { AgentVisitOutcome, VisitConfirmationProof } from './agent-visit-confirmation-contract';

const confirmationAuditFlag = 'confirmation:codex-macos', alreadyInRecordFlag = 'already_in_record';
type Transaction = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type NativeConfirmation = { challenge: VisitConfirmationChallenge; proof: VisitConfirmationProof; assertLive(): void };

export function agentConfirmationPatientState(patientId: string, expectedVersion: number): string {
    const patient = dbServer.select({ id: patients.id, version: patients.version, archived: patients.isArchived })
        .from(patients).where(and(eq(patients.id, patientId), activePatients())).get();
    if (!patient || patient.archived || patient.version !== expectedVersion) throw new AgentApplicationDenied(409);
    const rows = [
        dbServer.select({ id: therapies.id, version: therapies.version }).from(therapies).where(eq(therapies.patientId, patientId)).orderBy(therapies.id).all(),
        dbServer.select({ id: observations.id, version: observations.version }).from(observations).where(eq(observations.patientId, patientId)).orderBy(observations.id).all(),
        dbServer.select({ id: servicePrescriptions.id, version: servicePrescriptions.version }).from(servicePrescriptions)
            .where(eq(servicePrescriptions.patientId, patientId)).orderBy(servicePrescriptions.id).all(),
    ];
    return confirmationDigest(JSON.stringify([patient, rows]));
}

export function agentConfirmationFiscalCode(patientId: string): string {
    const patient = dbServer.select({ taxCode: patients.taxCode }).from(patients).where(and(eq(patients.id, patientId), activePatients())).get();
    const fiscalCode = patient?.taxCode.trim().toUpperCase();
    if (!fiscalCode || !/^[A-Z0-9]{16}$/u.test(fiscalCode)) throw new AgentApplicationDenied(409);
    return fiscalCode;
}

export class AgentApplicationDenied extends Error {
    constructor(readonly status: 403 | 404 | 409, readonly refusal?: Readonly<{ code: string; error: string; field: string }>) { super('AGENT_APPLICATION_DENIED'); }
}
const depositEvents = (visitId: string) => and(eq(auditEvents.requestId, visitId), eq(auditEvents.outcome, 'success'), eq(auditEvents.sourceSurface, 'agent'),
    eq(auditEvents.mandateRef, dbServer.select({ ref: agentCassettes.mandateRef }).from(agentCassettes).where(eq(agentCassettes.id, visitId))));
function itemEventIds(eventType: 'agent.item.applied' | 'agent.item.discarded', visitId: string, flag?: string): string[] {
    return [...new Set(dbServer.select({ id: auditEvents.subjectRef, metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(eq(auditEvents.eventType, eventType), depositEvents(visitId))).all()
        .flatMap(row => row.id && (!flag || JSON.parse(row.metadata ?? '{}').flags?.includes(flag)) ? [row.id] : []))];
}
export const agentAppliedItemIds = (visitId: string) => itemEventIds('agent.item.applied', visitId);
export const agentDiscardedItemIds = (visitId: string) => itemEventIds('agent.item.discarded', visitId);
export const agentCorrectedItemIds = (visitId: string) => itemEventIds('agent.item.applied', visitId, 'corrected');
function visitRecipients(visitId: string): string[] {
    return [...new Set(dbServer.select({ id: auditEvents.subjectRef }).from(auditEvents).where(and(eq(auditEvents.eventType, 'patient.updated'),
        eq(auditEvents.subjectType, 'patient'), depositEvents(visitId))).all().flatMap(row => row.id ? [row.id] : []))];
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

function agentItemDecisionFlag(decision: 'keep' | 'correct' | 'discard'): string {
    return { keep: 'kept', correct: 'corrected', discard: 'discarded' }[decision];
}
type AgentItemWrite = { request: Request; session: ServerSession; patientId: string; audit: RequiredAuditContext;
    provenance: NonNullable<RequiredAuditContext['agentProvenance']> };
function normalizedValues<T>(result: { ok: true; values: T } | { ok: false; error: string }): T {
    if (!result.ok) throw new AgentApplicationDenied(409);
    return result.values;
}
function admitAgentItemFields(item: AgentApplication['items'][number]): void {
    const refused = item.kind === 'therapy' ? rejectLockedFieldWrite('therapies', item.values)
        : item.kind === 'service' ? rejectLockedFieldWrite('service_prescriptions', item.values)
        : item.kind === 'checkup' ? rejectLockedFieldWrite('checkups', item.values) : null;
    if (refused) throw new AgentApplicationDenied(409);
}
function admitAgentProfileItems(request: Request, patientId: string, items: readonly AgentApplication['items'][number][]): void {
    for (const item of items) {
        const refused = item.kind === 'allergy' || item.kind === 'diagnosis' || item.kind === 'exemption' ? rejectUnreadFieldWrite('patients', item.values, request, patientId) : null;
        if (refused) throw new AgentApplicationDenied(409, refused.value);
    }
}
function writeAgentItem(tx: Transaction, write: AgentItemWrite, item: AgentApplication['items'][number], version: number, single = false): number | null {
    const { request, session, audit, provenance } = write;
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
            const status = parseTherapyStatus(fields.status ?? 'active');
            if (!status) throw new AgentApplicationDenied(409);
            const rows = tx.select().from(therapies).where(eq(therapies.patientId, base.patientId)).all();
            const { equivalent, target, changes, reason } = compareTherapies(rows, { ...fields, status, startDate: startDate ? 'nota' : '' });
            if (reason || target && !single || target?.therapyId !== item.therapyTarget?.therapyId
                || target?.expectedVersion !== item.therapyTarget?.expectedVersion) throw new AgentApplicationDenied(409);
            if (equivalent) return null;
            if (target) {
                result = updateTherapyOperationInTransaction(tx, { ...target, patientId: base.patientId, request: write.request,
                    values: changes, changedFields: Object.keys(changes), mode: 'web', audit });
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
            for (const [index, line] of lineItems.entries()) {
                const created = createHostServicePrescriptionItemInTransaction(tx, context, { id: item.id + '-item-' + (index + 1),
                    prescriptionId: item.id, ordinal: index + 1, ...line });
                if (created.status !== 201) throw new AgentApplicationDenied(409);
            }
            break;
        }
        case 'observation':
            result = createObservationOperationInTransaction(tx, { patientId: base.patientId, observationId: item.id, values: normalizedValues(normalizeObservationCreateInput(item.values, base)),
                changedFields: Object.keys(item.values), mode: 'web', audit }); break;
        case 'checkup':
            result = createCheckupOperationInTransaction(tx, { patientId: base.patientId, checkupId: item.id, mode: 'web', audit,
                values: { ...base, title: item.values.title, date: new Date(item.values.date), notes: item.values.notes, status: 'pending', source: 'ai_suggestion' },
                changedFields: Object.keys(item.values) }); break;
        case 'allergy': case 'diagnosis': case 'exemption':
            if (!Object.keys(item.values).length) return null;
            result = updatePatientOperationInTransaction(tx, { operationId: PATIENT_PROFILE_UPDATE_OPERATION.id, contractVersion: PATIENT_PROFILE_UPDATE_OPERATION.version,
                patientId: base.patientId, expectedVersion: version++, values: item.values, setPrimaryAmbulatory: false, audit }); break;
    }
    if (result.status !== 200 && result.status !== 201) throw new AgentApplicationDenied(409);
    return version;
}
function touchPatient(tx: Transaction, patientId: string, version: number, audit: RequiredAuditContext): number {
    const result = updatePatientOperationInTransaction(tx, { operationId: PATIENT_PROFILE_UPDATE_OPERATION.id, contractVersion: PATIENT_PROFILE_UPDATE_OPERATION.version,
        patientId, expectedVersion: version, values: {}, setPrimaryAmbulatory: false, audit });
    if (result.status !== 200) throw new AgentApplicationDenied(409);
    return version + 1;
}
export function applyAgentVisit(request: Request, session: ServerSession, value: unknown, selectedAmbulatoryId?: string | null): AgentApplicationReceipt {
    return commitAgentVisit(request, session, value, undefined, selectedAmbulatoryId);
}

export function applyConfirmedAgentVisit(request: Request, session: ServerSession, value: unknown, confirmation: NativeConfirmation): AgentApplicationReceipt {
    return commitAgentVisit(request, session, value, confirmation);
}

function commitAgentVisit(request: Request, session: ServerSession, value: unknown, confirmation?: NativeConfirmation, selectedAmbulatoryId?: string | null): AgentApplicationReceipt {
    const parsed = reviewedAgentApplicationSchema.safeParse(value);
    if (!parsed.success) throw new AgentApplicationDenied(409);
    const input = parsed.data;
    if (confirmation && !agentApplicationSchema.safeParse(value).success) throw new AgentApplicationDenied(409);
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
        const prior = tx.select().from(auditEvents).where(and(eq(auditEvents.eventType, 'agent.visit.applied'),
            eq(auditEvents.subjectRef, cassette.id), eq(auditEvents.requestId, receiptRequestId), eq(auditEvents.outcome, 'success'), eq(auditEvents.sourceSurface, 'agent'))).all();
        if (input.applicationId && tx.select({ visitId: auditEvents.subjectRef }).from(auditEvents)
            .where(and(eq(auditEvents.eventType, 'agent.visit.applied'), eq(auditEvents.requestId, receiptRequestId)))
            .all().some(event => event.visitId !== cassette.id)) throw new AgentApplicationDenied(409);
        const replay = prior.find(row => row.actorRef === session.userId && row.mandateRef === cassette.mandateRef && row.proposerRef === cassette.agentRef);
        const appliedIds = agentAppliedItemIds(cassette.id);
        const discardedIds = agentDiscardedItemIds(cassette.id);
        const pending = deposited.filter(item => !appliedIds.includes(item.id) && !discardedIds.includes(item.id));
        const decisions = new Map(input.decisions?.map(({ itemId, decision }) => [itemId, decision]));
        const omitted = (replay ? deposited : pending).filter(item => decisions.get(item.id) === 'discard');
        const discardedItemCount = omitted.length;
        const requestedDiscards = input.decisions?.filter(decision => decision.decision === 'discard').length ?? 0;
        const decisionReceipt = discardedItemCount ? { discardedItemCount } : {};
        const selected = (replay ? deposited : pending).filter(item => input.items.some(prepared => prepared.id === item.id));
        const deferred = new Set(input.deferredItemIds);
        if (deferred.size !== (input.deferredItemIds?.length ?? 0)
            || !replay && pending.some(item => deferred.has(item.id) === (decisions.get(item.id) === 'discard' || input.items.some(row => row.id === item.id)))) {
            throw new AgentApplicationDenied(409);
        }
        if (selected.length !== input.items.length || selected.some(item => !input.items.some(prepared => prepared.id === item.id && prepared.kind === item.kind))
            || discardedItemCount !== requestedDiscards
            || !replay && pending.length !== selected.length + discardedItemCount + deferred.size) throw new AgentApplicationDenied(409);
        const provenance = { proposerRef: cassette.agentRef, mandateRef: cassette.mandateRef, modelProvider: cassette.modelProvider };
        if (replay) {
            if (confirmation) throw new AgentApplicationDenied(409);
            if (!selected.every(item => appliedIds.includes(item.id)) || !omitted.every(item => discardedIds.includes(item.id))) throw new AgentApplicationDenied(409);
            const metadata = JSON.parse(replay.redactedMetadata!);
            if (metadata.reasonCode !== fingerprint || metadata.counts !== selected.length || !Number.isSafeInteger(metadata.resourceVersion) || metadata.resourceVersion < 1) throw new AgentApplicationDenied(409);
            return { visitId: cassette.id, phase: input.phase, status: 'applied', eventId: replay.eventId, itemCount: selected.length,
                patientVersion: metadata.resourceVersion, ...decisionReceipt, modelProvider: cassette.modelProvider, allowsClinicalEgress: Boolean(cassette.allowsClinicalEgress) };
        }
        if (visitRecipients(cassette.id).some(recipient => recipient !== input.patientId)) throw new AgentApplicationDenied(409);
        const baseFlags = [input.phase, ...confirmationFlags];
        const audit: RequiredAuditContext = { actorType: 'user', actorRef: session.userId, sourceSurface: 'agent', archiveGeneration: generation,
            agentProvenance: provenance, requestId: cassette.id, flags: baseFlags };
        if (input.newPatient) {
            const { taxCode, firstName, lastName, birthDate, ambulatoryId } = input.newPatient;
            const target = selectedAmbulatoryId
                ? tx.select({ id: ambulatories.id }).from(ambulatories).where(eq(ambulatories.id, selectedAmbulatoryId)).get()
                : tx.select({ id: ambulatories.id }).from(ambulatories).where(eq(ambulatories.isDefault, true)).get();
            const id = input.patientId;
            if (selectedAmbulatoryId === undefined || target?.id !== ambulatoryId || id !== cassette.id || input.expectedVersion !== 1
                || appliedIds.length || discardedIds.length || !selected.some(item => item.kind === 'pdf' || item.kind === 'note' || item.kind === 'transcription') || !isValidItalianTaxCode(taxCode)
                || (birthDate && !birthDateMatchesTaxCode(taxCode, birthDate))
                || tx.select({ id: patientRetiredIds.id }).from(patientRetiredIds).where(eq(patientRetiredIds.id, id)).get()
                || tx.select({ id: patients.id }).from(patients).where(eq(patients.id, id)).get()
                || hasPatientIdentifierConflict(tx, { id, ambulatoryId, taxCode, identifierType: 'cf' })) throw new AgentApplicationDenied(409);
            tx.insert(patients).values({ id, firstName: formatPatientNamePart(firstName), lastName: formatPatientNamePart(lastName),
                taxCode, identifierType: 'cf', ambulatoryId,
                birthDate: birthDate ? new Date(birthDate) : null, birthDatePrecision: birthDate ? 'exact' : 'unknown' }).run();
            tx.insert(patientsToAmbulatories).values({ patientId: id, ambulatoryId }).run();
            writeAuditEventInTransaction(tx, { ...audit, eventType: 'patient.created', outcome: 'success', subjectType: 'patient', subjectRef: id,
                redactedMetadata: { flags: audit.flags, resourceVersion: 1 } });
        }
        const patient = tx.select().from(patients).where(and(eq(patients.id, input.patientId), activePatients())).get();
        if (!patient || patient.isArchived) throw new AgentApplicationDenied(404);
        if (patient.version !== input.expectedVersion) throw new AgentApplicationDenied(409);
        admitAgentProfileItems(request, input.patientId, input.items);
        let version = input.expectedVersion;
        const write = { request, session, patientId: input.patientId, audit, provenance };
        for (const item of input.items) {
            const decision = decisions.get(item.id);
            const flags = decision ? [...baseFlags, 'item', agentItemDecisionFlag(decision)] : baseFlags;
            const written = writeAgentItem(tx, { ...write, audit: { ...audit, flags } }, item, version);
            version = written ?? version;
            writeAuditEventInTransaction(tx, { eventType: 'agent.item.applied', outcome: 'success', actorType: 'user', actorRef: session.userId,
                sourceSurface: 'agent', archiveGeneration: generation, agentProvenance: provenance, subjectType: 'agent_operation', subjectRef: item.id,
                requestId: cassette.id, redactedMetadata: { flags: written ? flags : [...flags, alreadyInRecordFlag] } });
        }
        for (const item of omitted) {
            recordDiscardedAgentItem(tx, cassette, audit, item.id, [input.phase, 'item', 'discarded']);
        }
        if (version === input.expectedVersion) version = touchPatient(tx, input.patientId, version, audit);
        const applied = new Set([...appliedIds, ...selected.map(item => item.id)]);
        const flags = [...baseFlags];
        if (deposited.every(item => applied.has(item.id))) flags.push(AGENT_CASSETTE_COMPLETE);
        confirmation?.assertLive();
        const eventId = writeAuditEventInTransaction(tx, { eventType: 'agent.visit.applied', outcome: 'success', actorType: 'user', actorRef: session.userId,
            sourceSurface: 'agent', archiveGeneration: generation, agentProvenance: provenance, subjectType: 'agent_operation', subjectRef: cassette.id,
            requestId: receiptRequestId, redactedMetadata: { reasonCode: fingerprint, resourceVersion: version, counts: input.items.length, flags } });
        if (discardedIds.length || discardedItemCount) closeDecidedVisit(tx, cassette, session, generation, provenance);
        return { visitId: cassette.id, phase: input.phase, status: 'applied', eventId, itemCount: input.items.length,
            patientVersion: version, ...decisionReceipt, modelProvider: cassette.modelProvider, allowsClinicalEgress: Boolean(cassette.allowsClinicalEgress) };
    }, { behavior: 'immediate' });
}

function visitDecisions(cassette: AgentCassette) {
    const applied = agentAppliedItemIds(cassette.id), discarded = agentDiscardedItemIds(cassette.id);
    const registrate = applied.length - itemEventIds('agent.item.applied', cassette.id, alreadyInRecordFlag).length, scartate = discarded.length;
    const restano = cassetteItems(cassette).filter(item => !applied.includes(item.id) && !discarded.includes(item.id)).length;
    const stato = restano ? (applied.length + scartate ? 'parziale' : 'in_attesa') : (applied.length ? 'registrata' : 'scartata');
    return { stato, registrate, corrette: agentCorrectedItemIds(cassette.id).length, scartate, restano } as const;
}

function visitDecisionState(cassette: AgentCassette): AgentVisitDecisionState {
    const { stato, scartate } = visitDecisions(cassette);
    return ({ in_attesa: 'pending', parziale: 'partial', registrata: scartate ? 'decided' : 'applied', scartata: 'decided' } as const)[stato];
}

function visitOfConfirmation(reference: string): string {
    return dbServer.select({ id: agentCassettes.id }).from(auditEvents)
        .innerJoin(agentCassettes, and(eq(agentCassettes.id, auditEvents.subjectRef), eq(agentCassettes.mandateRef, auditEvents.mandateRef)))
        .where(and(eq(auditEvents.sourceSurface, 'agent'), eq(auditEvents.requestId, reference),
            inArray(auditEvents.eventType, ['agent.visit.applied', 'agent.visit.confirmation.denied']))).get()?.id ?? '';
}

export function agentVisitOutcome(agent: { actorRef: string; agentRef: string; archiveGeneration: string }, reference: string): AgentVisitOutcome {
    const database = dbServer.$client;
    const cassette = readDepositedCassette(database, reference, agent) ?? readDepositedCassette(database, visitOfConfirmation(reference), agent);
    if (!cassette) return { stato: 'da_verificare' };
    const replacement = agentCassetteEvent(database, cassette, superseded);
    if (replacement) return { stato: 'sostituita', da: replacement.relatedVisitId };
    if (cassette.status === 'open' && !agentCassetteEvent(database, cassette, visitDiscarded)) return { stato: 'incompleta' };
    return visitDecisions(cassette);
}

function closeDecidedVisit(tx: Transaction, cassette: AgentCassette, session: ServerSession, generation: string,
    provenance: NonNullable<RequiredAuditContext['agentProvenance']>): AgentVisitDecisionState {
    const state = visitDecisionState(cassette);
    if (state === 'pending' || state === 'partial') return state;
    const [recipient, ...others] = visitRecipients(cassette.id);
    if (state === 'applied' && (!recipient || others.length)) throw new AgentApplicationDenied(409);
    writeAuditEventInTransaction(tx, { eventType: state === 'applied' ? 'agent.visit.applied' : 'agent.visit.decided', outcome: 'success', actorType: 'user',
        actorRef: session.userId, sourceSurface: 'agent', archiveGeneration: generation, agentProvenance: provenance, subjectType: 'agent_operation',
        subjectRef: cassette.id, requestId: state === 'applied' ? 'item:' + recipient : 'item:decided',
        redactedMetadata: { counts: cassetteItems(cassette).length, flags: state === 'applied' ? ['item', AGENT_CASSETTE_COMPLETE] : ['item', 'discarded'] } });
    return state;
}

export function decideAgentVisitItem(request: Request, session: ServerSession, value: unknown): AgentItemDecisionReceipt {
    const parsed = agentItemDecisionSchema.safeParse(value);
    if (!parsed.success) throw new AgentApplicationDenied(409);
    const input = parsed.data;
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    if (input.decision !== 'discard') admitAgentItemFields(input.item);
    const itemId = input.decision === 'discard' ? input.itemId : input.item.id;
    const kind = input.decision === 'discard' ? input.kind : input.item.kind;
    return dbServer.transaction(tx => {
        const { cassette, generation } = admittedCassette(session, input.visitId, input.cassetteRevision);
        const deposited = cassetteItems(cassette).find(item => item.id === itemId);
        if (!deposited || deposited.kind !== kind) throw new AgentApplicationDenied(409);
        const provenance = { proposerRef: cassette.agentRef, mandateRef: cassette.mandateRef, modelProvider: cassette.modelProvider };
        const decided = tx.select().from(auditEvents).where(and(eq(auditEvents.subjectRef, itemId), depositEvents(cassette.id),
            inArray(auditEvents.eventType, ['agent.item.applied', 'agent.item.discarded']))).all();
        if (decided.length) {
            const [prior] = decided;
            const metadata = decided.length === 1 && prior!.actorRef === session.userId && prior!.redactedMetadata ? JSON.parse(prior!.redactedMetadata) : null;
            if (metadata?.reasonCode !== fingerprint) throw new AgentApplicationDenied(409);
            return { visitId: cassette.id, itemId, decision: input.decision, status: 'decided', eventId: prior!.eventId,
                patientVersion: Number.isSafeInteger(metadata.resourceVersion) ? metadata.resourceVersion : null, visitState: visitDecisionState(cassette) };
        }
        const flags = ['item', agentItemDecisionFlag(input.decision)];
        let eventId: string, patientVersion: number | null = null;
        if (input.decision === 'discard') {
            eventId = recordDiscardedAgentItem(tx, cassette, {
                actorType: 'user', actorRef: session.userId, sourceSurface: 'agent', archiveGeneration: generation, agentProvenance: provenance,
            }, itemId, flags, fingerprint);
        } else {
            if (visitRecipients(cassette.id).some(recipient => recipient !== input.patientId)) throw new AgentApplicationDenied(409);
            const patient = tx.select().from(patients).where(and(eq(patients.id, input.patientId), activePatients())).get();
            if (!patient || patient.isArchived) throw new AgentApplicationDenied(404);
            if (patient.version !== input.expectedVersion) throw new AgentApplicationDenied(409);
            admitAgentProfileItems(request, input.patientId, [input.item]);
            const audit: RequiredAuditContext = { actorType: 'user', actorRef: session.userId, sourceSurface: 'agent', archiveGeneration: generation,
                agentProvenance: provenance, requestId: cassette.id, flags };
            const written = writeAgentItem(tx, { request, session, patientId: input.patientId, audit, provenance }, input.item, input.expectedVersion, true);
            let version = written ?? input.expectedVersion;
            if (version === input.expectedVersion) version = touchPatient(tx, input.patientId, version, audit);
            patientVersion = version;
            eventId = writeAuditEventInTransaction(tx, { eventType: 'agent.item.applied', outcome: 'success', actorType: 'user', actorRef: session.userId,
                sourceSurface: 'agent', archiveGeneration: generation, agentProvenance: provenance, subjectType: 'agent_operation', subjectRef: itemId,
                requestId: cassette.id, redactedMetadata: { reasonCode: fingerprint, resourceVersion: version,
                    flags: written ? flags : [...flags, alreadyInRecordFlag] } });
        }
        const visitState = closeDecidedVisit(tx, cassette, session, generation, provenance);
        return { visitId: cassette.id, itemId, decision: input.decision, status: 'decided', eventId, patientVersion, visitState };
    }, { behavior: 'immediate' });
}

function recordDiscardedAgentItem(tx: Transaction, cassette: AgentCassette, audit: Omit<RequiredAuditContext, 'flags'>,
    itemId: string, flags: string[], reasonCode?: string): string {
    return writeAuditEventInTransaction(tx, { ...audit, eventType: 'agent.item.discarded', outcome: 'success', subjectType: 'agent_operation',
        subjectRef: itemId, requestId: cassette.id, redactedMetadata: { reasonCode, flags } });
}

export function discardAgentVisit(session: ServerSession, value: unknown): AgentVisitDiscardReceipt {
    const parsed = agentVisitDiscardSchema.safeParse(value);
    if (!parsed.success) throw new AgentApplicationDenied(409);
    const { visitId, cassetteRevision } = parsed.data;
    return dbServer.transaction(tx => {
        const { cassette, generation } = ownedCassette(session, visitId, cassetteRevision);
        const prior = agentCassetteEvent(dbServer.$client, cassette, visitDiscarded);
        if (prior) return { visitId, status: 'discarded', eventId: prior.eventId };

        const decided = new Set([...agentAppliedItemIds(visitId), ...agentDiscardedItemIds(visitId)]);
        const pending = cassetteItems(cassette).filter(item => !decided.has(item.id));
        if (!pending.length && cassette.status === 'closed') throw new AgentApplicationDenied(409);

        const flags = ['visit_discarded'];
        const audit: RequiredAuditContext = { actorType: 'user', actorRef: session.userId, sourceSurface: 'agent', archiveGeneration: generation, flags,
            agentProvenance: { proposerRef: cassette.agentRef, mandateRef: cassette.mandateRef, modelProvider: cassette.modelProvider } };
        for (const item of pending) recordDiscardedAgentItem(tx, cassette, audit, item.id, ['item', 'discarded', ...flags]);
        const eventId = writeAuditEventInTransaction(tx, { ...audit, eventType: 'agent.visit.discarded', outcome: 'success', subjectType: 'agent_operation',
            subjectRef: visitId, requestId: visitId, redactedMetadata: { counts: pending.length, flags } });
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
