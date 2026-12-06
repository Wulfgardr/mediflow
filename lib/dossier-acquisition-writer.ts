import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNull, or } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { entries, entryRevisions, attachments, patients, prostheticPrescriptions, servicePrescriptions, therapies } from './schema';
import { activePatients } from './patient-lifecycle';
import { dossierAcquisitionJournal, dossierOwnsEntry, DOSSIER_ACQUISITION_EVENTS } from './dossier-acquisition-journal';
import { dossierAcquisitionReceiptSchema } from './dossier-acquisition-receipt';
import { createEntryOperationInTransaction, updateEntryOperationInTransaction } from './entry-write-operation';
import { writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import {
    dossierReview,
    type DossierAcquisitionDecision, type DossierAcquisitionItem, type DossierAcquisitionReceipt,
} from './domain/documents/dossier-acquisition';
import type { DossierAcquisitionCommit, DossierAcquisitionRequest } from './dossier-acquisition-protocol';

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type Target = Pick<DossierAcquisitionRequest, 'patientId' | 'attachmentId'>;
type Prepare = Extract<DossierAcquisitionRequest, { action: 'prepare' }>;
type Patient = Pick<typeof patients.$inferSelect, 'id' | 'firstName' | 'lastName' | 'taxCode' | 'birthDate' | 'version'>;
type Attachment = typeof attachments.$inferSelect;
type Host = Readonly<{ sessionId: string; audit: RequiredAuditContext; assertCurrent: () => void }>;
type ReadSource = (input: { bytes: Uint8Array; sha256: string; fileName: string; signal: AbortSignal;
    patients: readonly Patient[]; patientId: string }) => Promise<DossierAcquisitionDecision>;

const attachmentEvidence = (source: Attachment) => JSON.stringify([source.documentSourceRef, source.documentRevision,
    source.documentFreshnessEpoch, digest(source.data ?? '')]);
const patientEvidence = (rows: readonly Patient[]) => JSON.stringify(rows.map(row => [row.id, row.version, row.taxCode]));
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const isSealedSource = (source: Attachment) => Boolean(source.data?.startsWith('ENC:') || source.data?.startsWith('ENC2:'));

type Ticket = {
    sessionId: string; target: Target; sha256: string; evidence: string; previousRevision: number; patients: string; expiresAt: number;
    candidates: ReadonlyArray<Pick<DossierAcquisitionDecision['candidates'][number], 'itemId' | 'source' | 'date' | 'role'>>;
    items: readonly DossierAcquisitionItem[];
};

class DossierAcquisitionDenied extends Error {}

function receiptOf(target: Target, sourceSha256: string, items: DossierAcquisitionItem[]): DossierAcquisitionReceipt {
    return { patientId: target.patientId, attachmentId: target.attachmentId, sourceSha256, revision: 0, items };
}

function settled(receipt: DossierAcquisitionReceipt) {
    return receipt.items.some(item => item.status !== 'review');
}

function chart(tx: Tx) {
    return tx.select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, taxCode: patients.taxCode,
        birthDate: patients.birthDate, version: patients.version }).from(patients)
        .where(activePatients()).orderBy(patients.id).all();
}

function sourceOf(tx: Tx, target: Target) {
    return tx.select().from(attachments).where(and(eq(attachments.id, target.attachmentId), eq(attachments.patientId, target.patientId))).get();
}

function observedRows(tx: Tx, patientId: string) {
    return tx.select({ id: entries.id, version: entries.version }).from(entries)
        .where(and(eq(entries.patientId, patientId), isNull(entries.deletedAt))).orderBy(entries.id).all();
}

function versionsMatch(current: ReadonlyArray<{ id: string; version: number }>, seen: ReadonlyArray<{ id: string; version: number }>) {
    const versions = new Map(seen.map(({ id, version }) => [id, version]));
    return current.length === seen.length && current.every(({ id, version }) => versions.get(id) === version);
}

function save(tx: Tx, host: Host, receipt: DossierAcquisitionReceipt, action: 0 | 1) {
    host.assertCurrent();
    writeAuditEventInTransaction(tx, {
        ...host.audit, eventType: DOSSIER_ACQUISITION_EVENTS[action], outcome: 'success',
        subjectType: 'attachment', subjectRef: receipt.attachmentId,
        redactedMetadata: { dossierAcquisition: receipt, flags: [action === 0 ? 'deterministic-document' : 'document-withdrawal'] },
    });
    return receipt;
}

function withdrawItem(tx: Tx, host: Host, target: Target, item: DossierAcquisitionItem): DossierAcquisitionItem {
    if (!dossierOwnsEntry(item)) return item;
    const updated = (status: 'withdrawn' | 'withdrawal_blocked', reason: 'record_withdrawn' | 'record_modified' | 'record_has_derivatives'): DossierAcquisitionItem =>
        ({ ...item, status, reason });
    const row = tx.select().from(entries).where(and(eq(entries.id, item.recordId), eq(entries.patientId, target.patientId))).get();
    if (!row || row.deletedAt) return updated('withdrawn', 'record_withdrawn');
    const derived = tx.select({ id: entries.id }).from(entries).where(and(eq(entries.sourceEntryId, row.id), isNull(entries.deletedAt))).get()
        || tx.select({ id: therapies.id }).from(therapies).where(and(eq(therapies.sourceEntryId, row.id), isNull(therapies.deletedAt))).get()
        || tx.select({ id: prostheticPrescriptions.id }).from(prostheticPrescriptions).where(eq(prostheticPrescriptions.sourceEntryId, row.id)).get();
    const revised = tx.select({ id: entryRevisions.eventId }).from(entryRevisions).where(eq(entryRevisions.entryId, row.id)).get();
    if (derived) return updated('withdrawal_blocked', 'record_has_derivatives');
    if (row.version !== item.version || revised) return updated('withdrawal_blocked', 'record_modified');
    const result = updateEntryOperationInTransaction(tx, { entryId: row.id, expectedVersion: row.version, mode: 'web',
        values: { deletedAt: new Date() }, changedFields: ['deletedAt'],
        audit: { ...host.audit, flags: ['dossier-withdrawal'] } });
    if (result.status !== 200) throw new DossierAcquisitionDenied();
    return updated('withdrawn', 'record_withdrawn');
}

export function createDossierAcquisitionWriter(database: typeof dbServer, readSource: ReadSource) {
    const tickets = new Map<string, Ticket>();
    const preparing = new Set<string>();
    const immediate = <T>(host: Host, task: (tx: Tx) => T) => database.transaction(tx => {
        host.assertCurrent();
        const result = task(tx);
        host.assertCurrent();
        return result;
    }, { behavior: 'immediate' });
    const assertPatient = (tx: Tx, id: string) => {
        if (!tx.select({ id: patients.id }).from(patients).where(and(
            eq(patients.id, id), activePatients(), or(isNull(patients.isArchived), eq(patients.isArchived, false)))).get()) throw new DossierAcquisitionDenied();
    };
    return {
        load(host: Host, target: Target) {
            return immediate(host, tx => {
                assertPatient(tx, target.patientId);
                return dossierAcquisitionJournal(tx, target)[0] ?? null;
            });
        },
        async prepare(host: Host, input: Prepare, signal: AbortSignal) {
            const target = { patientId: input.patientId, attachmentId: input.attachmentId };
            const probe = immediate(host, tx => {
                assertPatient(tx, input.patientId);
                const found = dossierAcquisitionJournal(tx, { patientId: input.patientId, sourceSha256: input.sourceSha256 })[0];
                if (found && (settled(found) || found.attachmentId !== input.attachmentId)) return { receipt: found };
                const latest = dossierAcquisitionJournal(tx, target)[0];
                const source = sourceOf(tx, target);
                if (!source || !isSealedSource(source) || source.documentSourceRef !== input.expected.sourceRef
                    || source.documentRevision !== input.expected.revision || source.documentFreshnessEpoch !== input.expected.freshnessEpoch) {
                    return { receipt: receiptOf(target, input.sourceSha256, [dossierReview('source_changed')]) };
                }
                return { source, patients: chart(tx), previousRevision: latest?.revision ?? 0 };
            });
            if ('receipt' in probe) return { receipt: probe.receipt };
            for (const [id, ticket] of tickets) if (ticket.expiresAt <= Date.now()) tickets.delete(id);
            if (preparing.has(host.sessionId) || preparing.size >= 2 || tickets.size >= 24) {
                return { receipt: receiptOf(target, input.sourceSha256, [dossierReview('write_failed')]) };
            }
            const bytes = Buffer.from(input.bytes, 'base64');
            preparing.add(host.sessionId);
            try {
                if (bytes.length !== probe.source.size || bytes.toString('base64') !== input.bytes || digest(bytes) !== input.sourceSha256)
                    return { receipt: receiptOf(target, input.sourceSha256, [dossierReview('source_changed')]) };
                const decision = await readSource({ ...input, bytes, sha256: input.sourceSha256, signal, patients: probe.patients });
                signal.throwIfAborted();
                host.assertCurrent();
                const ticket = randomUUID();
                tickets.set(ticket, { sessionId: host.sessionId, target, sha256: input.sourceSha256, evidence: attachmentEvidence(probe.source),
                    previousRevision: probe.previousRevision, patients: patientEvidence(probe.patients), expiresAt: Date.now() + 60_000, items: decision.items,
                    candidates: decision.candidates.map(({ itemId, source, date, role }) => ({ itemId, source, date, role })) });
                return { ticket, candidates: decision.candidates };
            } finally { preparing.delete(host.sessionId); bytes.fill(0); }
        },
        commit(host: Host, input: DossierAcquisitionCommit) {
            const receipt = immediate(host, tx => {
                assertPatient(tx, input.patientId);
                const latest = dossierAcquisitionJournal(tx, input)[0];
                const ticket = tickets.get(input.ticket);
                const known = latest && (!ticket || latest.sourceSha256 === ticket.sha256) ? latest : undefined;
                if (known && (!ticket || settled(known) || known.revision !== ticket.previousRevision)) return known;
                if (latest && ticket && latest.revision !== ticket.previousRevision) return receiptOf(input, ticket.sha256, [dossierReview('comparison_changed')]);
                if (!ticket || ticket.sessionId !== host.sessionId || ticket.expiresAt <= Date.now()
                    || ticket.target.patientId !== input.patientId || ticket.target.attachmentId !== input.attachmentId) throw new DossierAcquisitionDenied();
                const duplicate = dossierAcquisitionJournal(tx, { patientId: input.patientId, sourceSha256: ticket.sha256 })[0];
                if (duplicate && duplicate.attachmentId !== input.attachmentId) return duplicate;
                const source = sourceOf(tx, input);
                if (!source || attachmentEvidence(source) !== ticket.evidence)
                    return receiptOf(input, ticket.sha256, [dossierReview('source_changed')]);
                const observed = observedRows(tx, input.patientId);
                const needsPrescriptions = ticket.candidates.some(candidate => candidate.role === 'requested_service');
                const prescriptions = needsPrescriptions
                    ? tx.select({ id: servicePrescriptions.id, version: servicePrescriptions.version }).from(servicePrescriptions)
                        .where(eq(servicePrescriptions.patientId, input.patientId)).all() : [];
                if (!versionsMatch(observed, input.observed) || !versionsMatch(prescriptions, input.observedPrescriptions ?? [])
                    || patientEvidence(chart(tx)) !== ticket.patients) return receiptOf(input, ticket.sha256, [dossierReview('comparison_changed')]);
                const versions = new Map(observed.map(({ id, version }) => [id, version]));
                const byId = new Map(input.rows.map(row => [row.itemId, row]));
                if (byId.size !== ticket.candidates.length || input.rows.length !== byId.size) throw new DossierAcquisitionDenied();
                const items = [...ticket.items];
                for (const candidate of ticket.candidates) {
                    const { itemId, source, date } = candidate;
                    const row = byId.get(itemId);
                    if (!row) throw new DossierAcquisitionDenied();
                    if (row.action === 'review') {
                        items.push(dossierReview(row.reason, itemId, source));
                        continue;
                    }
                    if (row.action === 'already_present') {
                        if (versions.get(row.record.id) !== row.record.version) throw new DossierAcquisitionDenied();
                        items.push({ itemId, source, status: 'already_present', reason: 'same_record', recordId: row.record.id, version: row.record.version });
                        continue;
                    }
                    const id = randomUUID();
                    const result = createEntryOperationInTransaction(tx, { id, patientId: input.patientId, mode: 'web',
                        values: { id, patientId: input.patientId, type: 'note',
                            date: new Date(`${date}T00:00:00Z`), title: row.title, content: row.content, metadata: row.metadata, attachments: row.attachments },
                        changedFields: ['type', 'date', 'title', 'content', 'metadata', 'attachments'],
                        audit: { ...host.audit, actorType: 'system', flags: ['dossier-acquisition'] } });
                    if (result.status !== 201) throw new DossierAcquisitionDenied();
                    items.push({ itemId, source, status: 'acquired', reason: 'record_created', recordId: id, version: 1 });
                }
                items.sort((left, right) => left.itemId.localeCompare(right.itemId, 'it', { numeric: true }));
                const next = dossierAcquisitionReceiptSchema.parse({
                    ...receiptOf(input, ticket.sha256, items), revision: ticket.previousRevision + 1,
                });
                if (known && JSON.stringify(known.items) === JSON.stringify(next.items)) return known;
                return save(tx, host, next, 0);
            });
            if (tickets.get(input.ticket)?.sessionId === host.sessionId) tickets.delete(input.ticket);
            return receipt;
        },
        withdraw(host: Host, input: Target & { itemId?: string }) {
            return immediate(host, tx => {
                assertPatient(tx, input.patientId);
                const receipt = dossierAcquisitionJournal(tx, input)[0];
                if (!receipt) return null;
                const items = receipt.items.map(item => input.itemId === undefined || item.itemId === input.itemId
                    ? withdrawItem(tx, host, input, item) : item);
                if (items.every((item, index) => JSON.stringify(item) === JSON.stringify(receipt.items[index]))) return receipt;
                return save(tx, host, { ...receipt, items, revision: receipt.revision + 1 }, 1);
            });
        },
    };
}
