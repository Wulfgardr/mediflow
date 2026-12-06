'use client';

import { db, type ClinicalEntry, type ServicePrescription } from './db';
import { notifyDbChange } from './live-query';
import { encodeBase64 } from './security/attachment-file-envelope';
import { isLockedDataPlaceholder } from './locked-field-guard';
import { dossierAcquisitionReceiptSchema } from './dossier-acquisition-receipt';
import { dossierReview, type DossierAcquisitionCandidate } from './domain/documents/dossier-acquisition';
import type { DossierAcquisitionCommit, DossierAcquisitionRequest } from './dossier-acquisition-protocol';

type Target = Pick<DossierAcquisitionRequest, 'patientId' | 'attachmentId'>;
type Prepare = Omit<Extract<DossierAcquisitionRequest, { action: 'prepare' }>, 'bytes' | 'action'> & { bytes: Uint8Array };

async function request<T>(body: DossierAcquisitionRequest, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const response = await fetch('/api/documents/dossier-acquisition', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    });
    if (!response.ok) throw new Error('Dossier acquisition unavailable');
    const data = await response.json();
    signal.throwIfAborted();
    return data as T;
}

function readReceipt(value: unknown) {
    return value == null ? null : dossierAcquisitionReceiptSchema.parse(value);
}

export async function loadAcquisition(target: Target, signal: AbortSignal) {
    return readReceipt((await request<{ receipt: unknown }>({ action: 'load', ...target }, signal)).receipt);
}

export async function withdrawAcquisition(target: Target & { itemId?: string }, signal: AbortSignal) {
    const receipt = readReceipt((await request<{ receipt: unknown }>({ action: 'withdraw', ...target }, signal)).receipt);
    if (receipt) notifyDbChange('entries');
    return receipt;
}

const dayOf = (entry: ClinicalEntry) => entry.date.toISOString().slice(0, 10);
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('it-IT');

function compareEntry(candidate: DossierAcquisitionCandidate, entries: readonly ClinicalEntry[],
    prescriptions: readonly ServicePrescription[]): ClinicalEntry | 'conflicting_record' | 'comparison_unreadable' | undefined {
    const peers = entries.filter(entry => entry.type === 'note' || (candidate.role === 'cda_document' && entry.type === 'exam'));
    if (peers.some(entry => isLockedDataPlaceholder(entry.title) || isLockedDataPlaceholder(entry.content)
        || isLockedDataPlaceholder(entry.metadata))) return 'comparison_unreadable';
    const named = peers.filter(entry => normalized(entry.title) === normalized(candidate.title) && dayOf(entry) === candidate.date);
    const equal = named.filter(entry => entry.content === candidate.text);
    const prescription = candidate.prescription;
    if (prescription) {
        if (candidate.role === 'requested_service') {
            if (prescriptions.some(item => isLockedDataPlaceholder(item.requestReference) || isLockedDataPlaceholder(item.serviceName))) {
                return 'comparison_unreadable';
            }
            if (prescriptions.some(item => item.requestReference?.trim() === prescription.nre
                || (item.prescribedAt.toISOString().slice(0, 10) === candidate.date
                    && (item.serviceCode === prescription.code || normalized(item.serviceName) === normalized(prescription.description))))) {
                return 'conflicting_record';
            }
        }
        const related = peers.filter(entry => {
            const previous = entry.metadata?.documentaryPrescription;
            return previous && typeof previous === 'object' && 'nre' in previous && 'code' in previous
                && previous.nre === prescription.nre && previous.code === prescription.code;
        });
        if (related.some(entry => !equal.includes(entry))) return 'conflicting_record';
    }
    if (named.length === 1 && equal.length === 1) return equal[0];
    if (named.length) return 'conflicting_record';
}

export async function acquireVerifiedDocument(input: Prepare, signal: AbortSignal) {
    const scope = db.getSessionReadSignal();
    const live = AbortSignal.any([scope, signal]);
    live.throwIfAborted();
    const target = { patientId: input.patientId, attachmentId: input.attachmentId };
    const prepare = await request<{ receipt: unknown } | { ticket: string; candidates: DossierAcquisitionCandidate[] }>(
        { action: 'prepare', ...input, bytes: encodeBase64(input.bytes) }, live);
    if ('receipt' in prepare) return readReceipt(prepare.receipt);
    const options = { signal: live, rejectAuthUnavailable: true };
    const [current, servicePrescriptions] = await Promise.all([
        db.entries.query({ patientId: input.patientId }).toArray(options),
        prepare.candidates.some(candidate => candidate.role === 'requested_service')
            ? db.servicePrescriptions.query({ patientId: input.patientId }).toArray(options) : [],
    ]);
    const entries = current.filter(entry => entry.patientId === input.patientId && !entry.deletedAt);
    const prescriptions = servicePrescriptions.filter(item => item.patientId === input.patientId);
    const observed = entries.flatMap(({ id, version }) => typeof version === 'number' ? [{ id, version }] : []);
    if (observed.length !== entries.length) return { ...target, sourceSha256: input.sourceSha256, revision: 0, items: [dossierReview('comparison_unreadable')] };
    const rows: DossierAcquisitionCommit['rows'] = [];
    for (const candidate of prepare.candidates) {
        const { itemId, source, role, prescription } = candidate;
        const comparison = compareEntry(candidate, entries, prescriptions);
        if (typeof comparison === 'string') {
            rows.push({ action: 'review', itemId, reason: comparison });
        } else if (comparison) {
            rows.push({ action: 'already_present', itemId, record: { id: comparison.id, version: comparison.version! } });
        } else {
            const metadata = { dossierAcquisition: { itemId, attachmentId: input.attachmentId, patientId: input.patientId, role, source },
                ...(prescription ? { documentaryPrescription: prescription } : {}) };
            const [title, content, sealedMetadata, attachments] = await Promise.all([
                db.sealLocalDraft(candidate.title), db.sealLocalDraft(candidate.text),
                db.sealLocalDraft(metadata), db.sealLocalDraft([input.attachmentId]),
            ]);
            rows.push({ action: 'create', itemId, title, content, metadata: sealedMetadata, attachments });
        }
    }
    const commit = { action: 'commit', ...target, ticket: prepare.ticket, observed,
        observedPrescriptions: prescriptions.map(({ id, version }) => ({ id, version })), rows } as const;
    try {
        const receipt = readReceipt((await request<{ receipt: unknown }>(commit, live)).receipt);
        if (receipt?.items.some(item => item.status === 'acquired')) notifyDbChange('entries');
        return receipt;
    } catch (error) {
        live.throwIfAborted();
        const receipt = await loadAcquisition(target, live);
        if (!receipt) throw error;
        notifyDbChange('entries');
        return receipt;
    }
}
