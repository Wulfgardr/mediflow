'use client';

import { clientArchiveGeneration } from './security/client-auth-api';
import { db, type Patient } from './db';
import { captureApiReadSession, isApiTableAuthUnavailableStatus, notifyApiAuthUnavailable, ReadUnansweredError, withinReadLimit } from './api-table-response';
import { PATIENT_NAMESAKE_REVIEW, patientDisplayName } from './patient-identity';
import { readWorkspacePatientDirectory } from './workspace-patient-directory';
import { notifyDbChange } from './live-query';
import { READ_PROOF_HEADER, readProofsFor, sha256Hex } from './read-proof-ledger';
import { openAgentVisit } from './agent-cassette-client';
import { clearVisitItems, agentItemAwaitsDecision, agentItemCanWrite, agentItemDecided, agentVisitAwaitsReview, agentVisitTakesDrafts, depositedWithoutCode, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision, reopenReviewedAgentItems, type AgentPatientIdentity, type AgentRecipientChoice, type AgentPhysicianChoices, type AgentVisitReview, type DraftAgentItemDecision, type DraftAgentVisitDecisions } from './agent-visit-review';
import { agentVisitPresentation, sealVisitConfirmationPresentation } from './agent-visit-confirmation-browser';
import type { VisitConfirmationTicket } from './agent-visit-confirmation-contract';
import { AGENT_CHART_CHANGED, reviewedAgentApplicationSchema, applicationProof, isProfileKind, type AgentCassetteIndexEntry, type AgentCassetteIndexPage, type AgentItemDecision, type AgentItemDecisionReceipt, type AgentVisitDiscardReceipt, type IncomingAgentCassette } from './agent-visit-application-contract';
import { publishAgentIncomingCount } from './agent-incoming-count';

type BatchResult = { applied: number; remaining: number; reasons: Array<{ message: string; count: number }> };
type BatchApplication = { processed: number; total: number; result?: never } | { result: BatchResult };
type PhysicianProfile = { doctorTaxCode?: string };
type VisitDraft = { revision: number; decisions: DraftAgentVisitDecisions };
type ApplicationError = { message: string; itemId?: string; fromBatch?: boolean; registered?: boolean };

export type ListedPatient = Pick<Patient, 'id' | 'firstName' | 'lastName' | 'taxCode' | 'birthDate' | 'birthYear' | 'birthDatePrecision' | 'identifierType' | 'isArchived' | 'version'>;

type Incoming = {
    visits: AgentVisitReview[]; unreadableVisits: AgentCassetteIndexEntry[]; patients: ListedPatient[];
    busy: boolean; refreshing: boolean; batch: BatchApplication | null; error: string | null;
    drafts: Partial<Record<string, VisitDraft>>; identities: Partial<Record<string, AgentPatientIdentity>>; applicationErrors: ReadonlyMap<string, ApplicationError>;
};
const empty: Incoming = { visits: [], unreadableVisits: [], patients: [], busy: false, refreshing: false,
    batch: null, error: null, drafts: {}, identities: {}, applicationErrors: new Map() };
let snapshot = empty;
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let reading = new AbortController();
const inspected = new WeakMap<AgentVisitReview, string>();
export const agentIncomingSnapshot = () => snapshot;
export const agentIncomingServerSnapshot = () => empty;
export function subscribeAgentIncoming(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
function publish(value: Incoming) { snapshot = value; publishAgentIncomingCount(value.visits.length + value.unreadableVisits.length); for (const listener of listeners) listener(); }

const recipients = new Map<string, { choice: AgentRecipientChoice; identity: string }>();
const chosenIdentity = (patients: readonly ListedPatient[], id: string) => JSON.stringify(patients.filter(patient => patient.id === id)
    .map(({ firstName, lastName, taxCode, identifierType, birthDate, birthYear, birthDatePrecision, isArchived }) => [firstName, lastName, taxCode, identifierType, birthDate, birthYear, birthDatePrecision, isArchived]));
const rememberRecipient = (visitRevision: string, choice: AgentRecipientChoice, patients: readonly ListedPatient[]) =>
    recipients.set(visitRevision, { choice, identity: chosenIdentity(patients, choice.chartId) });
const revisionKey = ({ id, revision }: Pick<AgentCassetteIndexEntry, 'id' | 'revision'>) => id + ':' + revision;
function emptyAgentIncoming() { unprovenApplications.clear(); validatedVisits.clear(); recipients.clear(); reading.abort(); reading = new AbortController(); publish(empty); }

const applicationErrorsWithout = (ids: readonly string[]) =>
    ids.reduce((errors, id) => { errors.delete(id); return errors; }, new Map(snapshot.applicationErrors));
export const currentDecisions = (drafts: Incoming['drafts'], { id, revision }: Pick<AgentCassetteIndexEntry, 'id' | 'revision'>): DraftAgentVisitDecisions =>
    drafts[id]?.revision === revision ? drafts[id].decisions : {};
const withoutDraft = (id: string) => Object.fromEntries(Object.entries(snapshot.drafts).filter(([key]) => key !== id));
const queued = (id: string) => snapshot.visits.find(({ visit }) => visit.cassette.id === id);
function publishApplicationError(visitId: string, error: ApplicationError) {
    snapshot.visits.filter(review => review.visit.cassette.id === visitId).forEach(review => inspected.delete(review));
    publish({ ...snapshot, applicationErrors: new Map(snapshot.applicationErrors).set(visitId, error) });
}

const inbox = '/api/agent-mandates/incoming';

type PendingApplication = { digest: string; revision: number; version: number; patientId: string; applied: string[]; discarded: string[] };
const unprovenApplications = new Map<string, PendingApplication>();
function provenVersion(pending: PendingApplication, proofs: unknown) {
    if (!Array.isArray(proofs)) return;
    const matching = proofs.filter(row => row?.applicationDigest === pending.digest);
    const proof = matching.length === 1 ? applicationProof.safeParse(matching[0]).data : undefined;
    if (proof?.patientVersion !== pending.version || proof.itemCount !== pending.applied.length) return;
    return proofs.filter(row => row?.eventId === proof.eventId).length === 1 ? proof.patientVersion : undefined;
}
function recordedVersion(id: string, row?: IncomingAgentCassette) {
    const pending = unprovenApplications.get(id);
    if (!row || !pending || !currentCassette(row, id, pending.revision)) return;
    const { recipientIds, appliedItemIds, discardedItemIds = [] } = row;
    if (JSON.stringify(recipientIds) !== JSON.stringify([pending.patientId])) return;
    const contains = (list: string[], ids: string[]) => Array.isArray(list) && ids.every(item => list.includes(item));
    if (!contains(appliedItemIds, pending.applied) || !contains(discardedItemIds, pending.discarded)) return;
    return provenVersion(pending, row.applications);
}
const validatedVisits = new Map<string, { tag: string | null; row: IncomingAgentCassette }>();

const unavailable = 'Cassetta non disponibile. Riprova.';
const failure = (error: unknown, fallback: string) => error instanceof Error && !(error instanceof ReadUnansweredError) ? error.message : fallback;
const readInSession = <T>(url: string, signal: AbortSignal, headers: HeadersInit = {}) => withinReadLimit(signal, async (bounded): Promise<{ response: Response; body: T | undefined }> => {
    const { sessionSignal, assertCurrent } = captureApiReadSession(() => db.getSessionReadSignal(), signal);
    assertCurrent();
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: bounded, headers });
    assertCurrent();
    if (isApiTableAuthUnavailableStatus(response.status)) notifyApiAuthUnavailable(response.status, sessionSignal);
    return { response, body: response.status === 200 ? await response.json() : undefined };
});
const fetchIncoming = async <T>(query: string, signal: AbortSignal): Promise<T> => (await readInSession<T>(inbox + query, signal)
    .catch(error => { throw error instanceof ReadUnansweredError ? error : new Error(unavailable); })).body ?? Promise.reject(new Error(unavailable));

async function postIncoming(path: string, input: object, signal: AbortSignal, patientId?: string): Promise<Response> {
    const response = await fetch(inbox + path, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json',
        ...(patientId !== undefined && { [READ_PROOF_HEADER]: readProofsFor(encodeURIComponent(patientId)) }) },
        body: JSON.stringify(input), signal }).then(async received => { await received.clone().arrayBuffer(); return received; }).catch(() => Response.error());
    if (isApiTableAuthUnavailableStatus(response.status)) await fetchIncoming('', signal).catch(() => undefined);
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
const registered = 'La visita è già registrata';
const uncertainDecision = 'Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.';
const notDecided = 'Questa richiesta non è stata accolta. Rileggi la visita.';
const refused = (response: Response, message: string) => new Error(response.status === 412 ? AGENT_CHART_CHANGED : message);

function sameItemDecisions(review: AgentVisitReview, { appliedItemIds, discardedItemIds = [] }: Pick<IncomingAgentCassette, 'appliedItemIds' | 'discardedItemIds'>) {
    const same = (ids: string[], current: string[]) => ids.length === current.length && ids.every(id => current.includes(id));
    return same(review.appliedItemIds, appliedItemIds) && same(review.discardedItemIds, discardedItemIds);
}
function sameReviewedVisit(before: AgentVisitReview, current: AgentVisitReview) {
    const target = ({ visit: { cassette }, patient, newPatient }: AgentVisitReview) => [cassette.revision, cassette.archiveGeneration,
        patient?.id, patient?.version, patient?.taxCode, patient?.identifierType, newPatient?.ambulatoryId, newPatient?.birthDate];
    const now = target(current);
    return target(before).every((field, i) => field === now[i]) && sameItemDecisions(before, current);
}
const matches = <T extends Record<string, unknown>>(row: T, expected: Partial<T>) => Object.entries(expected).every(([key, value]) => row[key] === value);
const currentCassette = (row: IncomingAgentCassette, id: string, revision: number) =>
    matches(row, { id, revision, status: 'closed', archiveGeneration: clientArchiveGeneration() });

async function reopenForApplication(review: AgentVisitReview, signal: AbortSignal): Promise<AgentVisitReview> {
    const { id, revision } = review.visit.cassette;
    const row = await fetchIncoming<IncomingAgentCassette>('?visit=' + encodeURIComponent(id), signal);
    if (row.appliedItemIds.some(itemId => !review.appliedItemIds.includes(itemId))) throw new Error(registered + ', tutta o in parte. Rileggi la cassetta.');
    if (!currentCassette(row, id, revision) || row.reviewBlock || !sameItemDecisions(review, row) || review.choice !== recipients.get(revisionKey(row))?.choice
        || row.appliedItemIds.length && (row.recipientIds?.length !== 1 || row.recipientIds[0] !== review.patient?.id)) throw new Error(notApplied);
    const items = await reopenReviewedAgentItems(review, row);
    if (!items) throw new Error(notApplied);
    return { ...review, correctedItemIds: row.correctedItemIds ?? [], visit: { ...review.visit, items } };
}
async function apply(review: AgentVisitReview, signal: AbortSignal, identity?: AgentPatientIdentity, drafts?: DraftAgentVisitDecisions,
    choices?: AgentPhysicianChoices, allowGroups = false) {
    const input = await prepareAgentApplication(review, signal, identity, drafts, choices, allowGroups);
    if (!input) throw new Error(notApplied);
    const digest = await sha256Hex(JSON.stringify(reviewedAgentApplicationSchema.parse(JSON.parse(JSON.stringify(input)))));
    const response = await postIncoming('', input, signal, input.patientId), answer = await response.json().catch(() => null);
    signal.throwIfAborted();
    if ([403, 404, 409, 412].includes(response.status) && (answer?.status === 'not_applied' || answer?.code === 'ARCHIVE_REPLACED')) {
        const { code, namesakes }: { code?: string; namesakes?: ListedPatient[] } = answer;
        if (code !== PATIENT_NAMESAKE_REVIEW.code || !namesakes) throw refused(response, notApplied);
        notifyDbChange('patients');
        publish({ ...snapshot, patients: [...snapshot.patients.filter(({ id }) => !namesakes.some(patient => patient.id === id)), ...namesakes] });
        throw new Error(PATIENT_NAMESAKE_REVIEW.error);
    }
    const profileUpdates = input.items.filter(item => isProfileKind(item.kind) && Object.keys(item.values).length).length;
    const version = input.expectedVersion + (input.items.length ? Math.max(1, profileUpdates) : 0);
    const discarded = input.decisions?.filter(item => item.decision === 'discard').map(item => item.itemId) ?? [];
    const pending = { digest, revision: input.cassetteRevision, version, patientId: input.patientId, applied: input.items.map(item => item.id), discarded };
    unprovenApplications.set(input.visitId, pending);
    const direct = response.status === 200 && matches({ discardedItemCount: 0, ...answer }, { status: 'applied', visitId: input.visitId, phase: input.phase,
        itemCount: input.items.length, discardedItemCount: discarded.length }) ? answer : null;
    const patientVersion = provenVersion(pending, [direct]) ?? recordedVersion(input.visitId,
        await fetchIncoming<IncomingAgentCassette>('?visit=' + input.visitId, signal).catch(() => undefined));
    signal.throwIfAborted();
    if (!patientVersion) throw new Error(uncertainDecision);
    unprovenApplications.delete(input.visitId);
    notifyDbChange();
    return { patientVersion, partial: Boolean(input.deferredItemIds?.length) };
}
export async function attemptNativeConfirmation(signal: AbortSignal, readPdf?: Parameters<typeof inspectAgentVisit>[4]) {
    const endpoint = '/api/agent-mandates/confirmation';
    const ticket: VisitConfirmationTicket | null = await withinReadLimit(signal, bounded =>
        fetch(endpoint, { cache: 'no-store', signal: bounded }).then(offer => offer.ok ? offer.json() : null));
    if (!ticket) return;
    const { reference, visitId, revision } = ticket, existing = queued(visitId);
    if (!existing?.patient?.version || existing.visit.cassette.revision !== revision) return;
    if ([depositedWithoutCode(existing), existing.blockers.length, existing.proposalBlockers.length, existing.itemNeeds.size, existing.appliedItemIds.length, existing.discardedItemIds.length].some(Boolean)) return;
    const proofs = readProofsFor(encodeURIComponent(existing.patient.id));
    const send = (input: unknown) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', [READ_PROOF_HEADER]: proofs },
        signal, body: JSON.stringify(input) });
    const prepare = await send({ action: 'prepare', reference, patientId: existing.patient.id, patientVersion: existing.patient.version });
    if (!prepare.ok) return;
    try {
        const { agreementPublicKey } = await prepare.json();
        const [row, patients, profile] = await Promise.all([fetchIncoming<IncomingAgentCassette>('?visit=' + visitId, signal),
            withinReadLimit(signal, bounded => db.patients.toArray({ signal: bounded, rejectAuthUnavailable: true })), readInSession<PhysicianProfile>('/api/auth/profile', signal)]);
        if (!profile.body || !currentCassette(row, visitId, revision) || !sameItemDecisions(existing, row)) return;
        const review = await inspectAgentVisit(row, patients, profile.body.doctorTaxCode ?? null, signal, readPdf);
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

const missingVisits = (listed: AgentCassetteIndexEntry[]) => [...new Set([...Object.keys(snapshot.drafts), ...snapshot.applicationErrors.keys()])]
    .filter(id => !listed.some(cassette => cassette.id === id));
async function readRegisteredVisits(ids: string[], patients: ListedPatient[], signal: AbortSignal): Promise<Array<[string, ApplicationError]>> {
    const rows = await Promise.all(ids.map(id => fetchIncoming<IncomingAgentCassette>('?visit=' + encodeURIComponent(id), signal)
        .then(row => row.id === id ? row : undefined)
        .catch(error => { if (error instanceof ReadUnansweredError) throw error; })));
    return rows.filter(row => row !== undefined)
        .filter(row => unprovenApplications.has(row.id) ? recordedVersion(row.id, row) : row.appliedItemIds.length)
        .map(({ id, recipientIds }) => [id, { message: registered + patients.filter(patient => recipientIds?.includes(patient.id))
            .map(patient => ' nella scheda di ' + patientDisplayName(patient)).join('') + '.', registered: true }]);
}

function publishIncomingVisits(visits: AgentVisitReview[], unreadableVisits: AgentCassetteIndexEntry[], patients: ListedPatient[], registeredVisits: Array<[string, ApplicationError]> = []) {
    const draftable = [...visits.filter(agentVisitTakesDrafts).map(({ visit }) => visit.cassette), ...unreadableVisits];
    const drafts = Object.fromEntries(draftable.filter(({ id, revision }) => snapshot.drafts[id]?.revision === revision).map(({ id }) => [id, snapshot.drafts[id]]));
    const dropped = Object.keys(snapshot.drafts).filter(id => !drafts[id]).map((id): [string, ApplicationError] => [id, { message: notDecided }]);
    const applicationErrors = new Map([...dropped, ...snapshot.applicationErrors, ...registeredVisits]);
    publish({ ...snapshot, visits, unreadableVisits, patients, drafts, applicationErrors, refreshing: false, error: null });
}

async function readAgentIncoming(signal: AbortSignal, readPdf?: Parameters<typeof inspectAgentVisit>[4]): Promise<void> {
    if (signal.aborted) return;
    publish({ ...snapshot, refreshing: true });
    try {
        let page = await fetchIncoming<AgentCassetteIndexPage>('', signal);
        if (!page.visits.length && !missingVisits([]).length) return publishIncomingVisits([], [], []);
        const [patients, { body: profile }, { body: context }] = await Promise.all([withinReadLimit(signal, readWorkspacePatientDirectory),
            readInSession<PhysicianProfile>('/api/auth/profile', signal), readInSession<{ ambulatoryId?: string }>('/api/context', signal)]);
        if (!profile) throw new Error('Profilo medico non disponibile.');
        const ambulatoryId = context ? context.ambulatoryId
            ?? (await withinReadLimit(signal, bounded => db.ambulatories.toArray({ signal: bounded, rejectAuthUnavailable: true }))).find(value => value.isDefault)?.id : undefined;
        const visits: AgentVisitReview[] = [], unreadableVisits: AgentCassetteIndexEntry[] = [];
        const chart = (review: AgentVisitReview) => JSON.stringify([patients.filter(patient => review.appliedItemIds.length
            ? patient.id === review.patient?.id : patient.taxCode.trim().toUpperCase() === review.visit.anchor.fiscalCode)
            .map(({ id, version, taxCode, identifierType, deletedAt, isArchived }) => [id, version, taxCode, identifierType, deletedAt, isArchived]),
            profile.doctorTaxCode, ambulatoryId, clientArchiveGeneration()]);
        for (;;) {
            for (const summary of page.visits) {
                let review: AgentVisitReview, cassette: string;
                try {
                    const validated = validatedVisits.get(summary.id);
                    const { response, body } = await readInSession<IncomingAgentCassette>(inbox + '?visit=' + summary.id, signal, { 'If-None-Match': validated?.tag ?? '' });
                    const row = response.status === 304 ? validated?.row : body;
                    if (!row || row.id !== summary.id) throw new Error(unavailable);
                    validatedVisits.set(summary.id, { tag: response.headers.get('ETag'), row });
                    if (recordedVersion(summary.id, row)) { unprovenApplications.delete(row.id); publish({ ...snapshot, applicationErrors: applicationErrorsWithout([row.id]) }); }
                    cassette = JSON.stringify({ ...row, anchorCiphertext: undefined, itemsCiphertext: undefined });
                    const known = queued(row.id);
                    if (known && inspected.get(known) === cassette + chart(known)) { visits.push(known); continue; }
                    const key = revisionKey(row), selected = recipients.get(key);
                    if (selected && selected.identity !== chosenIdentity(patients, selected.choice.chartId)) {
                        rememberRecipient(key, { chartId: '', owners: selected.choice.owners }, patients);
                        if (!row.appliedItemIds.length) publishApplicationError(row.id, { message: 'I dati della scheda sono cambiati. Controllali e scegli di nuovo la persona.' });
                    }
                    review = await inspectAgentVisit(row, patients, profile.doctorTaxCode ?? null, signal, readPdf, ambulatoryId, recipients.get(key)?.choice);
                } catch (error) {
                    if (signal.aborted || error instanceof ReadUnansweredError) throw error;
                    unreadableVisits.push(summary);
                    continue;
                }
                const { id, archiveGeneration, status, revision, depositedAt } = review.visit.cassette;
                if (archiveGeneration !== clientArchiveGeneration()) review.blockers.push('Visita da un archivio precedente. '
                    + (!review.registered ? 'Cerca la persona e controlla che cosa è già in cartella.'
                        : review.visit.items.some(item => item.kind === 'pdf') ? 'Apri i PDF per recuperarla nella scheda.' : 'Controlla che cosa è già in cartella.'));
                if (status === 'closed' && review.visit.items.length && review.visit.items.every(item => agentItemDecided(review, item.id))) continue;
                const shown = { ...review, documents: [], visit: { ...review.visit, cassette: { id, archiveGeneration, status, revision, depositedAt },
                    items: review.visit.items.map(item => item.kind === 'pdf' ? { ...item, value: { name: item.value.name } } : item) } };
                if (!shown.blockers.length && !shown.recipient) inspected.set(shown, cassette + chart(shown));
                visits.push(shown);
            }
            if (!page.next) break;
            page = await fetchIncoming<AgentCassetteIndexPage>('?after=' + page.next, signal);
        }
        const registeredVisits = await readRegisteredVisits(missingVisits([...visits.map(({ visit }) => visit.cassette), ...unreadableVisits]), patients, signal);
        signal.throwIfAborted();
        publishIncomingVisits(visits, unreadableVisits, patients, registeredVisits);
    } catch (error) {
        if (!signal.aborted) publish({ ...snapshot, refreshing: false, error: failure(error, 'La coda non è aggiornata: MediFlow non ha risposto. Premi «Aggiorna».') });
    }
}

export async function refreshAgentIncoming(signal = db.getSessionReadSignal(), readPdf?: Parameters<typeof inspectAgentVisit>[4]): Promise<void> {
    signal.addEventListener('abort', emptyAgentIncoming, { once: true });
    if (inFlight) return inFlight;
    reading = new AbortController();
    const active = AbortSignal.any([signal, reading.signal]);
    const task = Promise.resolve().then(() => readAgentIncoming(active, readPdf));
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
    let timer: ReturnType<typeof setTimeout> | undefined, confirming: Promise<void> | null = null;
    const run = async () => {
        clearTimeout(timer);
        if (document.visibilityState !== 'visible') return;
        await refreshAgentIncoming(signal);
        confirming ??= attemptNativeConfirmation(signal)
            .catch(() => undefined)
            .finally(() => { confirming = null; });
        clearTimeout(timer);
        if (!signal.aborted) timer = setTimeout(resume, agentIncomingPollDelay(location.pathname));
    };
    const resume = () => { void run(); };
    document.addEventListener('visibilitychange', resume);
    void run();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', resume); emptyAgentIncoming(); };
}
type ConfirmedAgentPatient = { visitId: string; revision: number; identity: AgentPatientIdentity };
export const applyReviewedAgentVisitAndCreatePatient = (confirmation: ConfirmedAgentPatient, choices?: AgentPhysicianChoices) =>
    applyReviews([confirmation.visitId], { confirmation, choices });
export const applyReviewedAgentVisits = (ids: string[], choices?: AgentPhysicianChoices) => applyReviews(ids, { choices });
export const applyAllReadyAgentVisits = (labels: Record<string, string> = {}) =>
    applyReviews(snapshot.visits.filter(visit => agentVisitAwaitsReview(visit)).map(visit => visit.visit.cassette.id), { batch: true, labels });

function summarizeAgentBatch(applied: number, failures: Map<string, string>): BatchResult {
    const reasons = new Map<string, number>();
    const add = (reason: string) => reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    for (const review of snapshot.visits) {
        add(failures.get(review.visit.cassette.id) || [...new Set(review.blockers)].join(' ') ||
            (review.newPatient ? review.recipient ? 'Paziente da scegliere' : 'Scheda da creare' : review.proposalBlockers.length ? 'Voci da decidere' : 'Pronte da applicare'));
    }
    for (const visit of snapshot.unreadableVisits) add(failures.get(visit.id) ?? 'Visita non leggibile');
    return { applied, remaining: snapshot.visits.length + snapshot.unreadableVisits.length,
        reasons: [...reasons].map(([message, count]) => ({ message, count })) };
}

async function applyReviews(ids: string[], { confirmation, batch = false, choices: individual, labels }: {
    labels?: Record<string, string>; confirmation?: ConfirmedAgentPatient; batch?: boolean; choices?: AgentPhysicianChoices;
}): Promise<number> {
    const reviewed = new Map(snapshot.visits.map(review => [review.visit.cassette.id, review]));
    let appliedCount = 0;
    await writeAgentIncoming(async signal => {
        const failures = new Map<string, string>();
        publish({ ...snapshot, applicationErrors: applicationErrorsWithout(ids),
            batch: batch ? { processed: 0, total: ids.length } : snapshot.batch });
        const versions = new Map<string, { reviewed: number; committed: number }>();
        for (const [index, id] of ids.entries()) {
            const before = reviewed.get(id), review = queued(id);
            try {
                if (!review) {
                    if (before && snapshot.unreadableVisits.some(visit => visit.id === id)) throw new Error(notApplied);
                    continue;
                }
                if (!before || !sameReviewedVisit(before, review)) throw new Error(notApplied);
                const { patient, visit: { cassette } } = review, { revision } = cassette;
                if (confirmation && (!confirmation.identity || !matches(confirmation, { visitId: id, revision }))) throw new Error(notApplied);
                const identity = confirmation?.identity, decisions = currentDecisions(snapshot.drafts, cassette);
                const choices = labels ? Object.fromEntries(review.visit.items.map(item =>
                    [item.id, { attestation: labels[id + ':' + revision + ':' + item.id] ?? '' }])) : individual;
                const group = batch ? review : clearVisitItems(review, decisions, choices).selected;
                if (!agentVisitAwaitsReview(group, identity, decisions, choices)) throw new Error(clearVisitItems(group, decisions, choices).block ?? notApplied);
                const reopened = await reopenForApplication(review, signal);
                const known = patient && versions.get(patient.id);
                if (known && known.reviewed === patient.version) {
                    reopened.patient = { ...patient, version: known.committed };
                    if (reopened.recipientCheck === known.reviewed) reopened.recipientCheck = known.committed;
                }
                const receipt = await apply(reopened, signal, identity, decisions, choices, !batch);
                if (patient?.version) versions.set(patient.id, { reviewed: patient.version, committed: receipt.patientVersion });
                appliedCount++;
                publish({ ...snapshot, visits: receipt.partial ? snapshot.visits : snapshot.visits.filter(value => value !== review), drafts: withoutDraft(id) });
            } catch (error) {
                if (signal.aborted) return;
                const message = failure(error, notApplied);
                failures.set(id, message);
                publishApplicationError(id, batch ? { message, fromBatch: true } : { message });
                if (error instanceof ReadUnansweredError) break;
            } finally {
                if (batch && !signal.aborted) publish({ ...snapshot, batch: { processed: index + 1, total: ids.length } });
            }
        }
        reading = new AbortController();
        await readAgentIncoming(AbortSignal.any([signal, reading.signal]));
        if (batch && !signal.aborted) publish({ ...snapshot, batch: { result: summarizeAgentBatch(appliedCount, failures) } });
    });
    return appliedCount;
}

export const canDiscardIncomingAgentVisit = (cassette: AgentCassetteIndexEntry) => cassette.archiveGeneration === clientArchiveGeneration();

export function stageNewAgentVisitItem(visitId: string, revision: number, itemId: string, decision: DraftAgentItemDecision | null): boolean {
    const review = queued(visitId);
    if (snapshot.busy || !review || !agentVisitTakesDrafts(review) || review.visit.cassette.revision !== revision || !agentItemAwaitsDecision(review, itemId)
        || (decision && decision.decision !== 'discard' && (!agentItemCanWrite(review) || review.visit.items.find(item => item.id === itemId)?.kind === 'observation'))) return false;
    const drafts = withoutDraft(visitId), decisions = { ...currentDecisions(snapshot.drafts, review.visit.cassette) };
    if (decision) decisions[itemId] = decision;
    else delete decisions[itemId];
    if (Object.keys(decisions).length) drafts[visitId] = { revision, decisions };
    publish({ ...snapshot, drafts, applicationErrors: applicationErrorsWithout([visitId]) });
    return true;
}

export function keepNewPatientIdentity(visitRevision: string, identity: AgentPatientIdentity) {
    publish({ ...snapshot, identities: { ...snapshot.identities, [visitRevision]: identity } });
}

export async function chooseAgentRecipient(visitRevision: string, choice: AgentRecipientChoice, shown: readonly ListedPatient[] = snapshot.patients): Promise<void> {
    rememberRecipient(visitRevision, choice, shown);
    publish({ ...snapshot, applicationErrors: applicationErrorsWithout([visitRevision.split(':')[0]!]), identities: { ...snapshot.identities, [visitRevision]: undefined }, visits: snapshot.visits.map(review => review.recipient && revisionKey(review.visit.cassette) === visitRevision
        ? { ...review, patient: null, newPatient: null, recipient: { ...review.recipient, choice } } : review) });
    reading.abort();
    while (reading.signal.aborted) await refreshAgentIncoming();
}

async function postItemDecision<T extends Record<string, unknown> & { eventId: string }>(input: object, expected: Partial<T>, signal: AbortSignal, patientId?: string): Promise<T> {
    const response = await postIncoming('/items', input, signal, patientId);
    const receipt: T | null = await response.json().catch(() => null);
    signal.throwIfAborted();
    if ([403, 404, 409].includes(response.status) && receipt?.status === 'not_decided') throw new Error(notDecided);
    if (!response.ok || typeof receipt?.eventId !== 'string' || !receipt.eventId.trim() || !matches(receipt, expected)) throw refused(response, uncertainDecision);
    return receipt;
}

export function discardIncomingAgentVisit({ id: visitId, revision: cassetteRevision }: AgentCassetteIndexEntry): Promise<void> {
    return writeAgentIncoming(async signal => {
        publish({ ...snapshot, applicationErrors: applicationErrorsWithout([visitId]) });
        try {
            await postItemDecision<AgentVisitDiscardReceipt>({ visitId, cassetteRevision, decision: 'discard_visit' }, { status: 'discarded', visitId }, signal);
            publish({ ...snapshot, drafts: withoutDraft(visitId), visits: snapshot.visits.filter(({ visit }) => visit.cassette.id !== visitId),
                unreadableVisits: snapshot.unreadableVisits.filter(visit => visit.id !== visitId) });
        } catch (error) {
            if (!signal.aborted) publishApplicationError(visitId, { message: failure(error, uncertainDecision) });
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
            const review = queued(visitId);
            if (!review || !sameReviewedVisit(reviewed, review)) throw new Error(notDecided);
            const reopened = decision === 'discard' ? review : await reopenForApplication(review, signal);
            const input = await prepareAgentItemDecision(reopened, itemId, decision, signal, correction);
            if (!input) throw new Error(notDecided);
            const receipt = await postItemDecision<AgentItemDecisionReceipt>(input, { status: 'decided', visitId, itemId, decision }, signal, reopened.patient?.id ?? '');
            if (decision !== 'discard') notifyDbChange();
            const patient = reopened.patient && receipt.patientVersion ? { ...reopened.patient, version: receipt.patientVersion } : reopened.patient;
            const marked = (ids: string[], add: boolean) => add ? [...new Set([...ids, itemId])] : ids;
            const updated: AgentVisitReview = { ...review, patient, ...(decision !== 'discard' && { recipient: undefined, recipientCheck: undefined }), appliedItemIds: marked(reopened.appliedItemIds, decision !== 'discard'),
                discardedItemIds: marked(reopened.discardedItemIds, decision === 'discard'), correctedItemIds: marked(reopened.correctedItemIds, decision === 'correct') };
            publish({ ...snapshot, visits: snapshot.visits.map(value => value === review ? updated : value)
                .filter(value => value !== updated || value.visit.items.some(item => !agentItemDecided(value, item.id))) });
            committed = receipt;
        } catch (error) {
            if (!signal.aborted) publishApplicationError(visitId, { itemId, message: failure(error, notDecided) });
        }
        if (committed && !signal.aborted) onCommitted?.(committed);
    });
    return committed !== undefined;
}
