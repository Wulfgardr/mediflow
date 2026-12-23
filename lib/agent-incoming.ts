'use client';

import { clientArchiveGeneration } from './security/client-auth-api';
import { db, type Patient } from './db';
import { captureApiReadSession, isApiTableAuthUnavailableStatus, notifyApiAuthUnavailable } from './api-table-response';
import { PATIENT_NAMESAKE_REVIEW } from './patient-identity';
import { readWorkspacePatientDirectory } from './workspace-patient-directory';
import { notifyDbChange } from './live-query';
import { READ_PROOF_HEADER, readProofsFor } from './read-proof-ledger';
import { openAgentVisit } from './agent-cassette-client';
import { clearVisitItems, agentItemAwaitsDecision, agentItemCanWrite, agentItemDecided, agentVisitAwaitsReview, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision, reopenReviewedAgentItems, type AgentPatientIdentity, type AgentPhysicianChoices, type AgentVisitReview, type DraftAgentItemDecision, type DraftAgentVisitDecisions } from './agent-visit-review';
import { agentVisitPresentation, sealVisitConfirmationPresentation } from './agent-visit-confirmation-browser';
import type { VisitConfirmationTicket } from './agent-visit-confirmation-contract';
import { AGENT_CHART_CHANGED, type AgentApplicationReceipt, type AgentCassetteIndexEntry, type AgentCassetteIndexPage, type AgentItemDecision, type AgentItemDecisionReceipt, type AgentVisitDiscardReceipt, type IncomingAgentCassette } from './agent-visit-application-contract';
import { publishAgentIncomingCount } from './agent-incoming-count';

type BatchResult = {
    applied: number;
    remaining: number;
    reasons: Array<{ message: string; count: number }>;
};
type BatchApplication = { processed: number; total: number; result?: never } | { result: BatchResult };
type VisitDraft = { revision: number; decisions: DraftAgentVisitDecisions };
type ApplicationError = { message: string; itemId?: string; fromBatch?: boolean };

export type ListedPatient = Pick<Patient, 'id' | 'firstName' | 'lastName' | 'taxCode' | 'birthDate' | 'birthYear' | 'isArchived' | 'version'>;

const noPatients: ListedPatient[] = [];
const noIdentities: Partial<Record<string, AgentPatientIdentity>> = {};
const noApplicationErrors: ReadonlyMap<string, ApplicationError> = new Map();
const empty = {
    visits: [] as AgentVisitReview[],
    unreadableVisits: [] as AgentCassetteIndexEntry[],
    patients: noPatients,
    busy: false,
    refreshing: false,
    batch: null as BatchApplication | null,
    drafts: {} as Partial<Record<string, VisitDraft>>,
    identities: noIdentities,
    error: null as string | null,
    applicationErrors: noApplicationErrors,
};
let snapshot = empty;
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let reading = new AbortController();
const inspected = new WeakMap<AgentVisitReview, string>();
export const agentIncomingSnapshot = () => snapshot;
export const agentIncomingServerSnapshot = () => empty;
export function subscribeAgentIncoming(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
function publish(value: typeof empty) { snapshot = value; publishAgentIncomingCount(value.visits.length + value.unreadableVisits.length); for (const listener of listeners) listener(); }

function emptyAgentIncoming() { validatedVisits.clear(); publish(empty); }

function applicationErrorsWithout(visitIds: readonly string[]) {
    const errors = new Map(snapshot.applicationErrors);
    for (const id of visitIds) errors.delete(id);
    return errors;
}

function publishApplicationError(visitId: string, error: ApplicationError) {
    snapshot.visits.filter(review => review.visit.cassette.id === visitId).forEach(review => inspected.delete(review));
    publish({ ...snapshot, applicationErrors: new Map(snapshot.applicationErrors).set(visitId, error) });
}

const inbox = '/api/agent-mandates/incoming';

const validatedVisits = new Map<string, { tag: string | null; row: IncomingAgentCassette }>();

async function readIncoming<T>(response: Response): Promise<T> {
    if (!response.ok) throw new Error('Cassetta non disponibile. Riprova.');
    return response.json();
}
async function readInSession(url: string, signal: AbortSignal, headers: HeadersInit = {}): Promise<Response> {
    const { sessionSignal, assertCurrent } = captureApiReadSession(() => db.getSessionReadSignal(), signal);
    assertCurrent();
    const response = await fetch(url, { cache: 'no-store', signal, headers });
    assertCurrent();
    if (isApiTableAuthUnavailableStatus(response.status)) notifyApiAuthUnavailable(response.status, sessionSignal);
    return response;
}
const fetchIncoming = async <T>(query: string, signal: AbortSignal): Promise<T> =>
    readIncoming(await readInSession(inbox + query, signal).catch(() => Response.error()));

async function postIncoming(path: string, input: object, signal: AbortSignal, patientId?: string): Promise<Response> {
    const response = await fetch(inbox + path, { method: 'POST', headers: { 'Content-Type': 'application/json',
        ...(patientId !== undefined && { [READ_PROOF_HEADER]: readProofsFor(encodeURIComponent(patientId)) }) },
        body: JSON.stringify(input), signal }).catch(() => Response.error());
    if (isApiTableAuthUnavailableStatus(response.status)) await fetchIncoming('', signal);
    return response;
}

export async function readIncomingAgentPdf(visitId: string, revision: number, itemId: string) {
    const signal = db.getSessionReadSignal();
    const row = await fetchIncoming<IncomingAgentCassette>('?visit=' + encodeURIComponent(visitId), signal);
    if (row.id !== visitId || row.revision !== revision) throw new Error('La cassetta è cambiata. Rileggila prima di aprire il PDF.');
    const visit = await openAgentVisit(row);
    signal.throwIfAborted();
    const item = visit.items.find(value => value.id === itemId && value.kind === 'pdf');
    if (typeof item?.value.name !== 'string' || typeof item.value.base64 !== 'string') throw new Error('PDF non disponibile.');
    return { name: item.value.name, base64: item.value.base64 };
}

const notApplied = 'La visita non è stata applicata. Rileggi la cassetta.';
const notDecided = 'La voce non è stata decisa. Rileggi la visita.';
const refused = (response: Response, message: string) => new Error(response.status === 412 ? AGENT_CHART_CHANGED : message);

function sameItemIds(before: readonly string[], after: readonly string[]) {
    return before.length === after.length && before.every(id => after.includes(id));
}

function sameItemDecisions(review: AgentVisitReview, current: Pick<IncomingAgentCassette, 'appliedItemIds' | 'discardedItemIds'>) {
    return sameItemIds(review.appliedItemIds, current.appliedItemIds)
        && sameItemIds(review.discardedItemIds, current.discardedItemIds ?? []);
}

function sameReviewedVisit(before: AgentVisitReview, current: AgentVisitReview) {
    return before === current || (before.visit.cassette.revision === current.visit.cassette.revision
        && before.visit.cassette.archiveGeneration === current.visit.cassette.archiveGeneration
        && before.patient?.id === current.patient?.id && before.patient?.version === current.patient?.version
        && before.newPatient?.ambulatoryId === current.newPatient?.ambulatoryId
        && before.newPatient?.birthDate === current.newPatient?.birthDate
        && sameItemDecisions(before, current));
}

async function reopenForApplication(review: AgentVisitReview, signal: AbortSignal): Promise<AgentVisitReview> {
    const { id, revision } = review.visit.cassette;
    const row = await fetchIncoming<IncomingAgentCassette>('?visit=' + encodeURIComponent(id), signal);
    if (row.id !== id || row.revision !== revision || row.status !== 'closed' || row.reviewBlock
        || row.archiveGeneration !== clientArchiveGeneration() || !sameItemDecisions(review, row)) throw new Error(notApplied);
    const items = await reopenReviewedAgentItems(review, row);
    signal.throwIfAborted();
    if (!items) throw new Error(notApplied);
    return { ...review, appliedItemIds: row.appliedItemIds, discardedItemIds: row.discardedItemIds ?? [], correctedItemIds: row.correctedItemIds ?? [], visit: { ...review.visit, items } };
}
async function apply(review: AgentVisitReview, signal: AbortSignal, identity?: AgentPatientIdentity, drafts?: DraftAgentVisitDecisions,
    choices?: AgentPhysicianChoices, allowGroups = false) {
    const input = await prepareAgentApplication(review, signal, identity, drafts, choices, allowGroups);
    if (!input) throw new Error(notApplied);
    signal.throwIfAborted();
    const response = await postIncoming('', input, signal, input.patientId);
    if (!response.ok) {
        const { code, namesakes }: { code?: string; namesakes?: ListedPatient[] } = await response.json().catch(() => ({}));
        signal.throwIfAborted();
        if (code !== PATIENT_NAMESAKE_REVIEW.code || !namesakes) throw refused(response, notApplied);
        notifyDbChange('patients');
        publish({ ...snapshot, patients: [...snapshot.patients.filter(({ id }) => !namesakes.some(patient => patient.id === id)), ...namesakes] });
        throw new Error(PATIENT_NAMESAKE_REVIEW.error);
    }
    const receipt: AgentApplicationReceipt = await response.json();
    signal.throwIfAborted();
    const discarded = input.decisions?.filter(item => item.decision === 'discard') ?? [];
    if (receipt.status !== 'applied' || receipt.visitId !== input.visitId || receipt.phase !== input.phase
        || receipt.itemCount !== input.items.length || (receipt.discardedItemCount ?? 0) !== discarded.length) {
        throw new Error('Ricevuta non verificabile. Rileggi la cassetta.');
    }
    notifyDbChange();
    return { ...receipt, partial: Boolean(input.deferredItemIds?.length) };
}
export async function attemptNativeConfirmation(signal: AbortSignal, readPdf?: Parameters<typeof inspectAgentVisit>[4]) {
    const endpoint = '/api/agent-mandates/confirmation';
    const offer = await fetch(endpoint, { cache: 'no-store', signal });
    if (!offer.ok) return;
    const ticket: VisitConfirmationTicket | null = await offer.json();
    if (!ticket) return;
    const existing = snapshot.visits.find(review => review.visit.cassette.id === ticket.visitId && review.visit.cassette.revision === ticket.revision);
    if (!existing?.patient?.version || existing.blockers.length || existing.proposalBlockers.length || existing.itemNeeds.size
        || existing.visit.items.some(item => agentItemDecided(existing, item.id))) return;
    const proofs = readProofsFor(encodeURIComponent(existing.patient.id));
    const send = (input: unknown) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', [READ_PROOF_HEADER]: proofs },
        signal, body: JSON.stringify(input) });
    const reference = ticket.reference;
    const prepare = await send({ action: 'prepare', reference, patientId: existing.patient.id, patientVersion: existing.patient.version });
    if (!prepare.ok) return;
    try {
        const { agreementPublicKey } = await prepare.json();
        const [row, patients, profile] = await Promise.all([
            fetchIncoming<IncomingAgentCassette>('?visit=' + ticket.visitId, signal),
            db.patients.toArray({ signal, rejectAuthUnavailable: true }),
            readInSession('/api/auth/profile', signal),
        ]);
        if (!profile.ok || row.id !== ticket.visitId || row.revision !== ticket.revision || row.archiveGeneration !== clientArchiveGeneration()
            || row.status !== 'closed') return;
        const { doctorTaxCode } = await profile.json();
        const review = await inspectAgentVisit(row, patients, doctorTaxCode ?? null, signal, readPdf);
        const plan = await prepareAgentApplication(review, signal);
        if (!plan || plan.patientId !== existing.patient.id || plan.expectedVersion !== existing.patient.version) return;
        const presentation = await sealVisitConfirmationPresentation(reference, agreementPublicKey, await agentVisitPresentation(review, plan));
        signal.throwIfAborted();
        const shown = await send({ action: 'show', reference, plan, presentation });
        if (shown.ok) notifyDbChange();
    } finally {
        if (!signal.aborted) await send({ action: 'dismiss', reference }).catch(() => undefined);
    }
}

function publishIncomingVisits(visits: AgentVisitReview[], unreadableVisits: AgentCassetteIndexEntry[], patients: ListedPatient[]) {
    const draftable = [
        ...visits.filter(review => review.newPatient).map(({ visit }) => visit.cassette),
        ...unreadableVisits,
    ];
    const drafts = Object.fromEntries(draftable.flatMap(({ id, revision }) => {
        const draft = snapshot.drafts[id];
        return draft?.revision === revision ? [[id, draft]] : [];
    }));
    const applicationErrors = new Map(snapshot.applicationErrors);
    for (const id of Object.keys(snapshot.drafts)) {
        if (!drafts[id] && !applicationErrors.has(id)) applicationErrors.set(id, { message: notDecided });
    }
    publish({ ...snapshot, visits, unreadableVisits, patients, drafts, applicationErrors, refreshing: false, error: null });
}

async function readAgentIncoming(signal: AbortSignal, readPdf?: Parameters<typeof inspectAgentVisit>[4]): Promise<void> {
    if (signal.aborted) return;
    publish({ ...snapshot, refreshing: true, error: null });
    try {
        signal.throwIfAborted();
        let page = await fetchIncoming<AgentCassetteIndexPage>('', signal);
        if (!page.visits.length) {
            signal.throwIfAborted();
            publishIncomingVisits([], [], []);
            return;
        }
        const [patients, profileResponse, contextResponse] = await Promise.all([readWorkspacePatientDirectory(signal),
            readInSession('/api/auth/profile', signal), readInSession('/api/context', signal)]);
        if (!profileResponse.ok) throw new Error('Profilo medico non disponibile.');
        const profile: { doctorTaxCode?: string } = await profileResponse.json();
        const context: { ambulatoryId?: string } = contextResponse.ok ? await contextResponse.json() : {};
        const ambulatoryId = contextResponse.ok ? context.ambulatoryId
            ?? (await db.ambulatories.toArray({ signal, rejectAuthUnavailable: true })).find(value => value.isDefault)?.id : undefined;
        const visits: AgentVisitReview[] = [];
        const unreadableVisits: AgentCassetteIndexEntry[] = [];
        const chart = (review: AgentVisitReview) => JSON.stringify([patients.filter(patient => patient.taxCode.trim().toUpperCase() === review.visit.anchor.fiscalCode).map(patient => [patient.id, patient.version, patient.identifierType, patient.deletedAt, patient.isArchived]), profile.doctorTaxCode, ambulatoryId, clientArchiveGeneration()]);
        for (;;) {
            for (const summary of page.visits) {
                signal.throwIfAborted();
                let review: AgentVisitReview, cassette: string;
                try {
                    const validated = validatedVisits.get(summary.id);
                    const response = await readInSession(inbox + '?visit=' + summary.id, signal, { 'If-None-Match': validated?.tag ?? '' });
                    const row: IncomingAgentCassette = response.status === 304 ? validated!.row : await readIncoming(response);
                    validatedVisits.set(summary.id, { tag: response.headers.get('ETag'), row });
                    cassette = JSON.stringify({ ...row, anchorCiphertext: undefined, itemsCiphertext: undefined });
                    const known = snapshot.visits.find(value => value.visit.cassette.id === row.id && inspected.get(value) === cassette + chart(value));
                    if (known && !known.blockers.length) { visits.push(known); continue; }
                    review = await inspectAgentVisit(row, patients, profile.doctorTaxCode ?? null, signal, readPdf, ambulatoryId);
                } catch (error) {
                    if (signal.aborted) throw error;
                    unreadableVisits.push(summary);
                    continue;
                }
                const { id, archiveGeneration, status, revision, depositedAt } = review.visit.cassette;
                if (archiveGeneration !== clientArchiveGeneration()) review = { ...review, blockers: [...review.blockers, 'Visita da un archivio precedente. Apri i PDF per recuperarla nella scheda.'] };
                if (status === 'closed' && review.visit.items.length && review.visit.items.every(item => agentItemDecided(review, item.id))) continue;
                const shown = { ...review, documents: [], visit: { ...review.visit, cassette: { id, archiveGeneration, status, revision, depositedAt },
                    items: review.visit.items.map(item => item.kind === 'pdf' ? { ...item, value: { name: item.value.name } } : item) } };
                inspected.set(shown, cassette + chart(shown));
                visits.push(shown);
            }
            if (!page.next) break;
            page = await fetchIncoming<AgentCassetteIndexPage>('?after=' + page.next, signal);
        }
        signal.throwIfAborted();
        publishIncomingVisits(visits, unreadableVisits, patients);
    } catch (error) {
        if (!signal.aborted) publish({ ...snapshot, refreshing: false, error: error instanceof Error ? error.message : 'Cassetta non disponibile. Riprova.' });
    }
}

export async function refreshAgentIncoming(signal = db.getSessionReadSignal(), readPdf?: Parameters<typeof inspectAgentVisit>[4]): Promise<void> {
    if (inFlight) return inFlight;
    signal.addEventListener('abort', emptyAgentIncoming, { once: true });
    reading = new AbortController();
    const task = Promise.resolve().then(() => readAgentIncoming(AbortSignal.any([signal, reading.signal]), readPdf));
    inFlight = task;
    try { await task; } finally { if (inFlight === task) inFlight = null; }
}

async function writeAgentIncoming(write: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const signal = db.getSessionReadSignal();
    if (signal.aborted) return;
    reading.abort();
    const task = Promise.resolve(inFlight).then(async () => { if (!signal.aborted) await write(signal); });
    inFlight = task;
    publish({ ...snapshot, busy: true });
    try { await task; } finally {
        if (inFlight === task) { inFlight = null; if (!signal.aborted) publish({ ...snapshot, busy: false, refreshing: false }); }
    }
}

export const agentIncomingPollDelay = (pathname: string) => pathname.startsWith('/da-decidere') ? 5000 : 15000;

export function startAgentIncoming(): () => void {
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, db.getSessionReadSignal()]);
    let timer: ReturnType<typeof setTimeout> | undefined, running = false;
    const run = async () => {
        clearTimeout(timer);
        if (running || document.visibilityState !== 'visible') return;
        running = true;
        try {
            await refreshAgentIncoming(signal);
            await attemptNativeConfirmation(signal).catch(() => undefined);
        } finally { running = false; }
        if (!signal.aborted) timer = setTimeout(() => { void run(); }, agentIncomingPollDelay(location.pathname));
    };
    const resume = () => { void run(); };
    document.addEventListener('visibilitychange', resume);
    void run();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', resume); emptyAgentIncoming(); };
}
type ConfirmedAgentPatient = { visitId: string; revision: number; identity: AgentPatientIdentity };
export function applyReviewedAgentVisitAndCreatePatient(confirmation: ConfirmedAgentPatient, choices?: AgentPhysicianChoices): Promise<number> {
    return applyReviews([confirmation.visitId], { confirmation, choices });
}
export function applyReviewedAgentVisits(ids: string[], choices?: AgentPhysicianChoices): Promise<number> {
    return applyReviews(ids, { choices });
}

export function applyAllReadyAgentVisits(labels: Record<string, string> = {}): Promise<number> {
    return applyReviews(snapshot.visits.filter(visit => agentVisitAwaitsReview(visit)).map(visit => visit.visit.cassette.id), { batch: true, labels });
}

function summarizeAgentBatch(applied: number, failures: Map<string, string>): BatchResult {
    const reasons = new Map<string, number>();
    const add = (reason: string) => reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    for (const review of snapshot.visits) {
        const failure = failures.get(review.visit.cassette.id);
        if (failure) add(failure);
        else if (review.blockers.length) add([...new Set(review.blockers)].join(' '));
        else if (review.newPatient) add('Scheda da creare');
        else if (review.proposalBlockers.length) add('Voci da decidere');
        else add('Pronte da applicare');
    }
    for (const visit of snapshot.unreadableVisits) add(failures.get(visit.id) ?? 'Visita non leggibile');
    return { applied, remaining: snapshot.visits.length + snapshot.unreadableVisits.length,
        reasons: [...reasons].map(([message, count]) => ({ message, count })) };
}

async function applyReviews(ids: string[], { confirmation, batch = false, choices: individual, labels }: {
    labels?: Record<string, string>;
    confirmation?: ConfirmedAgentPatient; batch?: boolean; choices?: AgentPhysicianChoices;
}): Promise<number> {
    const reviewed = new Map(snapshot.visits.map(review => [review.visit.cassette.id, review]));
    let appliedCount = 0;
    await writeAgentIncoming(async signal => {
        const failures = new Map<string, string>();
        publish({ ...snapshot, applicationErrors: applicationErrorsWithout(ids),
            batch: batch ? { processed: 0, total: ids.length } : snapshot.batch });
        const versions = new Map<string, { reviewed: number; committed: number }>();
        for (const [index, id] of ids.entries()) {
            if (signal.aborted) return;
            const before = reviewed.get(id);
            const review = snapshot.visits.find(value => value.visit.cassette.id === id);
            try {
                if (before && !review && snapshot.unreadableVisits.some(visit => visit.id === id)) throw new Error(notApplied);
                if (!review) continue;
                if (!before || !sameReviewedVisit(before, review)) throw new Error(notApplied);
                const patient = review.patient;
                const identity = confirmation?.visitId === id && confirmation.revision === review.visit.cassette.revision
                    ? confirmation.identity : undefined;
                const draft = snapshot.drafts[id];
                const decisions = draft?.revision === review.visit.cassette.revision ? draft.decisions : undefined;
                const choices = labels ? Object.fromEntries(review.visit.items.map(item => [
                    item.id, { attestation: labels[id + ':' + review.visit.cassette.revision + ':' + item.id] ?? '' },
                ])) : individual;
                if ((confirmation && !identity) || !agentVisitAwaitsReview(batch ? review : clearVisitItems(review, decisions, choices).selected, identity, decisions, choices)) throw new Error(notApplied);
                const reopened = await reopenForApplication(review, signal);
                const known = patient && versions.get(patient.id);
                const expectedVersion = known?.reviewed === patient?.version ? known?.committed : patient?.version;
                const current = patient ? { ...reopened, patient: { ...patient, version: expectedVersion } } : reopened;
                const receipt = await apply(current, signal, identity, decisions, choices, !batch);
                if (patient?.version) versions.set(patient.id, { reviewed: patient.version, committed: receipt.patientVersion });
                appliedCount++;
                const drafts = { ...snapshot.drafts };
                delete drafts[id];
                publish({ ...snapshot, visits: receipt.partial ? snapshot.visits : snapshot.visits.filter(value => value !== review), drafts });
            } catch (error) {
                if (signal.aborted) return;
                const message = error instanceof Error ? error.message : notApplied;
                if (batch) failures.set(id, message);
                publishApplicationError(id, batch ? { message, fromBatch: true } : { message });
            } finally {
                if (batch && !signal.aborted) publish({ ...snapshot, batch: { processed: index + 1, total: ids.length } });
            }
        }
        await readAgentIncoming(signal);
        if (batch && !signal.aborted) publish({ ...snapshot, batch: { result: summarizeAgentBatch(appliedCount, failures) } });
    });
    return appliedCount;
}

export function canDiscardIncomingAgentVisit(cassette: AgentCassetteIndexEntry): boolean {
    return cassette.archiveGeneration === clientArchiveGeneration();
}

export function stageNewAgentVisitItem(visitId: string, revision: number, itemId: string, decision: DraftAgentItemDecision | null): boolean {
    const review = snapshot.visits.find(({ visit }) => visit.cassette.id === visitId && visit.cassette.revision === revision);
    if (snapshot.busy || !review?.newPatient || !agentItemAwaitsDecision(review, itemId)
        || (decision && decision.decision !== 'discard' && !agentItemCanWrite(review))) return false;
    const existing = snapshot.drafts[visitId];
    const decisions = { ...(existing?.revision === revision ? existing.decisions : {}) };
    if (decision) decisions[itemId] = decision;
    else delete decisions[itemId];
    const drafts = { ...snapshot.drafts };
    if (Object.keys(decisions).length) drafts[visitId] = { revision, decisions };
    else delete drafts[visitId];
    publish({ ...snapshot, drafts, applicationErrors: applicationErrorsWithout([visitId]) });
    return true;
}

export function keepNewPatientIdentity(visitRevision: string, identity: AgentPatientIdentity) {
    publish({ ...snapshot, identities: { ...snapshot.identities, [visitRevision]: identity } });
}

export function discardIncomingAgentVisit(cassette: AgentCassetteIndexEntry): Promise<void> {
    const { id: visitId, revision: cassetteRevision } = cassette;
    const message = 'La visita non è stata scartata. Aggiorna e riprova.';
    return writeAgentIncoming(async signal => {
        publish({ ...snapshot, applicationErrors: applicationErrorsWithout([visitId]) });
        try {
            const response = await postIncoming('/items', { visitId, cassetteRevision, decision: 'discard_visit' }, signal);
            if (!response.ok) throw new Error(message);
            const receipt: AgentVisitDiscardReceipt = await response.json();
            signal.throwIfAborted();
            if (receipt.status !== 'discarded' || receipt.visitId !== visitId || !receipt.eventId) throw new Error(message);
            const drafts = { ...snapshot.drafts };
            delete drafts[visitId];
            publish({ ...snapshot, drafts, visits: snapshot.visits.filter(({ visit }) => visit.cassette.id !== visitId),
                unreadableVisits: snapshot.unreadableVisits.filter(visit => visit.id !== visitId) });
        } catch {
            if (!signal.aborted) publishApplicationError(visitId, { message });
        }
    });
}

export async function decideAgentVisitItem(reviewed: AgentVisitReview, itemId: string, decision: AgentItemDecision,
    correction?: Record<string, string>, onCommitted?: (receipt: AgentItemDecisionReceipt) => void): Promise<boolean> {
    const visitId = reviewed.visit.cassette.id;
    let committed: AgentItemDecisionReceipt | undefined;
    await writeAgentIncoming(async signal => {
        publish({ ...snapshot, applicationErrors: applicationErrorsWithout([visitId]) });
        try {
            const review = snapshot.visits.find(value => value.visit.cassette.id === visitId);
            if (!review || !sameReviewedVisit(reviewed, review)) throw new Error(notDecided);
            const reopened = decision === 'discard' ? review : await reopenForApplication(review, signal);
            const input = await prepareAgentItemDecision(reopened, itemId, decision, signal, correction);
            if (!input) throw new Error(notDecided);
            const response = await postIncoming('/items', input, signal, reopened.patient?.id ?? '');
            if (!response.ok) throw refused(response, notDecided);
            const receipt: AgentItemDecisionReceipt = await response.json();
            signal.throwIfAborted();
            if (receipt.status !== 'decided' || receipt.visitId !== visitId || receipt.itemId !== itemId || receipt.decision !== decision
                || typeof receipt.eventId !== 'string' || !receipt.eventId) throw new Error('Ricevuta non verificabile. Rileggi la visita.');
            if (decision !== 'discard') notifyDbChange();
            const patient = reopened.patient && receipt.patientVersion ? { ...reopened.patient, version: receipt.patientVersion } : reopened.patient;
            const marked = (ids: string[], add: boolean) => add ? [...new Set([...ids, itemId])] : ids;
            const updated: AgentVisitReview = { ...review, patient, appliedItemIds: marked(reopened.appliedItemIds, decision !== 'discard'),
                discardedItemIds: marked(reopened.discardedItemIds, decision === 'discard'), correctedItemIds: marked(reopened.correctedItemIds, decision === 'correct') };
            publish({ ...snapshot, visits: snapshot.visits.map(value => value === review ? updated : value)
                .filter(value => value !== updated || value.visit.items.some(item => !agentItemDecided(value, item.id))) });
            committed = receipt;
        } catch (error) {
            if (!signal.aborted) publishApplicationError(visitId, { itemId, message: error instanceof Error ? error.message : notDecided });
        }
        if (committed && !signal.aborted) onCommitted?.(committed);
    });
    return committed !== undefined;
}
