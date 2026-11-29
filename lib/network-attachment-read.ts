import { and, desc, eq } from 'drizzle-orm';
import { buildAttachmentPath } from './attachment-path';
import { dbServer } from './db-server';
import type {
    AttachmentDetail,
    AttachmentSummary,
} from './api/v1/types';
import {
    isDocumentOcrQueueReason,
    isDocumentOcrQueueState,
    type DocumentOcrQueueReason,
} from './domain/documents/document-ocr-queue';
import { attachments, patientsToAmbulatories } from './schema';
import { ofActivePatient } from './patient-lifecycle';

const NETWORK_DOCUMENT_OCR_QUEUE_REASONS: ReadonlySet<string> = new Set<DocumentOcrQueueReason>([
    'text_layer_absent',
    'text_too_short',
    'image_or_scan',
    'corrupted_pdf',
    'password_protected',
    'paired_upload',
]);

export function toNetworkDocumentOcrQueueReason(value: unknown): AttachmentSummary['ocrQueueReason'] {
    return typeof value === 'string' && NETWORK_DOCUMENT_OCR_QUEUE_REASONS.has(value)
        ? value as AttachmentSummary['ocrQueueReason']
        : null;
}

export const NETWORK_ATTACHMENT_READ_CAPABILITY = 'network.replica.readonly-documents';

export const NETWORK_ATTACHMENT_METADATA_COLUMNS = {
    documentSourceRef: attachments.documentSourceRef,
    documentRevision: attachments.documentRevision,
    documentFreshnessEpoch: attachments.documentFreshnessEpoch,
    id: attachments.id,
    patientId: attachments.patientId,
    name: attachments.name,
    type: attachments.type,
    size: attachments.size,
    path: attachments.path,
    summarySnapshot: attachments.summarySnapshot,
    parseEvidenceArtifactSnapshot: attachments.parseEvidenceArtifactSnapshot,
    ocrQueueState: attachments.ocrQueueState,
    ocrQueueReason: attachments.ocrQueueReason,
    ocrQueueUpdatedAt: attachments.ocrQueueUpdatedAt,
    ocrReplayArtifactSnapshot: attachments.ocrReplayArtifactSnapshot,
    createdAt: attachments.createdAt,
} as const;

type AttachmentSummaryRow = Omit<typeof attachments.$inferSelect, 'data'>;

function toIsoString(value: unknown): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toAttachmentSummary(row: AttachmentSummaryRow): AttachmentSummary {
    return {
        currentness: { sourceRef: row.documentSourceRef, revision: row.documentRevision, freshnessEpoch: row.documentFreshnessEpoch },
        id: row.id,
        patientId: row.patientId,
        name: row.name,
        type: row.type,
        size: row.size,
        path: buildAttachmentPath(row.path, row.name, row.id),
        summarySnapshot: row.summarySnapshot ?? null,
        parseEvidenceArtifactSnapshot: row.parseEvidenceArtifactSnapshot ?? null,
        ocrQueueState: isDocumentOcrQueueState(row.ocrQueueState) ? row.ocrQueueState : null,
        ocrQueueReason: isDocumentOcrQueueReason(row.ocrQueueReason)
            ? toNetworkDocumentOcrQueueReason(row.ocrQueueReason)
            : null,
        ocrQueueUpdatedAt: toIsoString(row.ocrQueueUpdatedAt),
        ocrReplayArtifactSnapshot: row.ocrReplayArtifactSnapshot ?? null,
        createdAt: toIsoString(row.createdAt),
    };
}

export async function listNetworkScopedAttachments(
    patientId: string,
    scopeAmbulatoryId: string
): Promise<AttachmentSummary[]> {
    const rows = await dbServer
        .select(NETWORK_ATTACHMENT_METADATA_COLUMNS)
        .from(attachments)
        .innerJoin(patientsToAmbulatories, eq(attachments.patientId, patientsToAmbulatories.patientId))
        .where(and(
            eq(attachments.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
        ))
        .orderBy(desc(attachments.createdAt));

    return rows.map(toAttachmentSummary);
}

export async function getNetworkScopedAttachment(
    patientId: string,
    attachmentId: string,
    scopeAmbulatoryId: string
): Promise<AttachmentDetail | null> {
    const row = await dbServer
        .select({ attachment: attachments })
        .from(attachments)
        .innerJoin(patientsToAmbulatories, eq(attachments.patientId, patientsToAmbulatories.patientId))
        .where(and(
            eq(attachments.id, attachmentId),
            eq(attachments.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
        ))
        .get();

    if (!row) return null;

    return {
        ...toAttachmentSummary(row.attachment),
        data: row.attachment.data ?? null,
    };
}
