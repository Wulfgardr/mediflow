import { and, eq, sql } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { auditEvents } from './schema';
import { dossierAcquisitionReceiptSchema, type DossierAcquisitionItem, type DossierAcquisitionReceipt } from './domain/documents/dossier-acquisition';

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];

export const DOSSIER_ACQUISITION_EVENTS = ['dossier.acquisition.recorded', 'dossier.acquisition.withdrawn'] as const;

export function dossierAcquisitionJournal(tx: Tx, key: { patientId: string; attachmentId?: string; sourceSha256?: string }) {
    const rows = tx.select({ metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(
        sql`${auditEvents.eventType} in (${DOSSIER_ACQUISITION_EVENTS[0]}, ${DOSSIER_ACQUISITION_EVENTS[1]})`,
        sql`json_extract(${auditEvents.redactedMetadata}, '$.dossierAcquisition.patientId') = ${key.patientId}`,
        key.attachmentId === undefined ? undefined : eq(auditEvents.subjectRef, key.attachmentId),
        key.sourceSha256 === undefined ? undefined
            : sql`json_extract(${auditEvents.redactedMetadata}, '$.dossierAcquisition.sourceSha256') = ${key.sourceSha256}`,
    )).all();
    const byDocument = new Map<string, DossierAcquisitionReceipt>();
    for (const { metadata } of rows) {
        const receipt = dossierAcquisitionReceiptSchema.parse(JSON.parse(metadata ?? '{}').dossierAcquisition);
        if ((byDocument.get(receipt.attachmentId)?.revision ?? 0) < receipt.revision) byDocument.set(receipt.attachmentId, receipt);
    }
    return [...byDocument.values()];
}

export function dossierOwnsEntry(item: DossierAcquisitionItem): item is DossierAcquisitionItem & { recordId: string; version: number } {
    return (item.status === 'acquired' || item.status === 'withdrawal_blocked') && !!item.recordId && !!item.version;
}

export function hasActiveDossierAcquisition(tx: Tx, patientId: string, attachmentId: string): boolean {
    const receipts = dossierAcquisitionJournal(tx, { patientId, attachmentId });
    return receipts.some(receipt => receipt.items.some(dossierOwnsEntry));
}

export function retiredDossierEntry(tx: Tx, patientId: string, id: string): boolean {
    return dossierAcquisitionJournal(tx, { patientId }).some(receipt => receipt.items.some(item =>
        item.recordId === id && item.status === 'withdrawn'));
}
