export const DOCUMENT_SOURCE_PROVENANCE_AUDIT_SCHEMA_VERSION = 'mediflow.document_source_provenance_audit.v1';

export type DocumentSourceProvenanceCategory =
    | 'stored_binary'
    | 'summary_only'
    | 'archive_match_candidate'
    | 'ambiguous'
    | 'unrecoverable';

export type DocumentSourceProvenanceArchiveMatchKind =
    | 'hash'
    | 'filename'
    | 'metadata'
    | 'byte_size';

export interface DocumentSourceProvenanceArchiveCandidate {
    matchKind: DocumentSourceProvenanceArchiveMatchKind;
    patientScoped: boolean;
    collisionCount?: number | null;
    bytes?: number | null;
}

export interface DocumentSourceProvenanceAttachmentInput {
    id: string;
    patientId: string;
    fileName: string;
    mimeType?: string | null;
    storedBinaryBytes?: number | null;
    hasStoredBinary?: boolean | null;
    summarySnapshotChars?: number | null;
    hasSummarySnapshot?: boolean | null;
    archiveCandidates?: DocumentSourceProvenanceArchiveCandidate[] | null;
}

export interface DocumentSourceProvenanceAuditOptions {
    minSummaryChars?: number;
}

export interface DocumentSourceProvenanceAuditItem {
    attachmentId: string;
    patientId: string;
    fileName: string;
    fileKind: string;
    category: DocumentSourceProvenanceCategory;
    reason: string;
    evidence: {
        storedBinaryPresent: boolean;
        storedBinaryBytes: number;
        summarySnapshotUsable: boolean;
        summarySnapshotChars: number;
        archiveCandidateCount: number;
        patientScopedArchiveCandidateCount: number;
        ambiguousArchiveCandidateCount: number;
        safeArchiveCandidateCount: number;
    };
    nextStep:
        | 'use_existing_stored_binary_for_reviewable_planner'
        | 'summary_only_reviewable_backfill_candidate'
        | 'review_archive_match_then_reuse_wul_202_gate'
        | 'exclude_until_provenance_is_disambiguated'
        | 'mark_unrecoverable_without_new_source';
}

export interface DocumentSourceProvenanceAuditReport {
    schemaVersion: typeof DOCUMENT_SOURCE_PROVENANCE_AUDIT_SCHEMA_VERSION;
    generatedAt: string;
    options: Required<DocumentSourceProvenanceAuditOptions>;
    safety: {
        readOnly: true;
        writesAttempted: 0;
        rawTextIncluded: false;
        candidateArtifactsIncluded: false;
        futureApplyRequiresWul202Gate: true;
    };
    totals: {
        attachments: number;
        storedBinary: number;
        summaryOnly: number;
        archiveMatchCandidate: number;
        ambiguous: number;
        unrecoverable: number;
    };
    items: DocumentSourceProvenanceAuditItem[];
}

const DEFAULT_MIN_SUMMARY_CHARS = 24;

function numericBytes(value: number | null | undefined): number {
    return Number.isFinite(value) && (value as number) > 0 ? Math.floor(value as number) : 0;
}

function fileKind(fileName: string, mimeType: string | null | undefined): string {
    const extension = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() : '';
    if (extension && /^[a-z0-9]+$/.test(extension)) return `.${extension}`;
    if (mimeType?.includes('/')) return mimeType.toLowerCase();
    return 'unknown';
}

function archiveEvidence(candidates: DocumentSourceProvenanceArchiveCandidate[]) {
    const scoped = candidates.filter(candidate => candidate.patientScoped);
    const unique = scoped.filter(candidate => (candidate.collisionCount ?? 1) === 1);
    return {
        archiveCandidateCount: candidates.length,
        patientScopedArchiveCandidateCount: scoped.length,
        ambiguousArchiveCandidateCount: candidates.length - unique.length,
        safeArchiveCandidateCount: unique.filter(candidate => ['hash', 'filename', 'metadata'].includes(candidate.matchKind)).length,
    };
}

function classifyAttachment(
    input: DocumentSourceProvenanceAttachmentInput,
    options: Required<DocumentSourceProvenanceAuditOptions>,
): DocumentSourceProvenanceAuditItem {
    const archiveCandidates = input.archiveCandidates ?? [];
    const storedBinaryBytes = numericBytes(input.storedBinaryBytes);
    const storedBinaryPresent = Boolean(input.hasStoredBinary) || storedBinaryBytes > 0;
    const summarySnapshotChars = Math.max(0, Math.floor(input.summarySnapshotChars ?? 0));
    const summarySnapshotUsable = summarySnapshotChars >= options.minSummaryChars;
    const evidence = { storedBinaryPresent, storedBinaryBytes, summarySnapshotUsable, summarySnapshotChars, ...archiveEvidence(archiveCandidates) };
    const base = {
        attachmentId: input.id,
        patientId: input.patientId,
        fileName: input.fileName,
        fileKind: fileKind(input.fileName, input.mimeType),
        evidence,
    };

    const result = (category: DocumentSourceProvenanceCategory, reason: string, nextStep: DocumentSourceProvenanceAuditItem['nextStep']) =>
        ({ ...base, category, reason, nextStep });
    if (storedBinaryPresent) return result('stored_binary',
        'Attachment has a stored binary payload available for the existing reviewable planner.', 'use_existing_stored_binary_for_reviewable_planner');
    if (summarySnapshotUsable) return result('summary_only',
        'No stored binary is available, but a summary-sized source exists for reviewable artifact planning.', 'summary_only_reviewable_backfill_candidate');
    if (evidence.safeArchiveCandidateCount === 1 && !evidence.ambiguousArchiveCandidateCount) return result('archive_match_candidate',
        'Exactly one patient-scoped archive candidate has strong provenance metadata.', 'review_archive_match_then_reuse_wul_202_gate');
    if (archiveCandidates.length) return result('ambiguous',
        'Archive candidates exist, but provenance is ambiguous, weak, or outside patient scope.', 'exclude_until_provenance_is_disambiguated');
    return result('unrecoverable',
        'No stored binary, usable summary, or safe archive provenance candidate is available.', 'mark_unrecoverable_without_new_source');

}

export function buildDocumentSourceProvenanceAuditReport(
    attachments: DocumentSourceProvenanceAttachmentInput[],
    options: DocumentSourceProvenanceAuditOptions = {},
): DocumentSourceProvenanceAuditReport {
    const resolvedOptions = {
        minSummaryChars: Math.max(1, Math.floor(options.minSummaryChars ?? DEFAULT_MIN_SUMMARY_CHARS)),
    };
    const items = attachments.map((attachment) => classifyAttachment(attachment, resolvedOptions));

    return {
        schemaVersion: DOCUMENT_SOURCE_PROVENANCE_AUDIT_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        options: resolvedOptions,
        safety: {
            readOnly: true,
            writesAttempted: 0,
            rawTextIncluded: false,
            candidateArtifactsIncluded: false,
            futureApplyRequiresWul202Gate: true,
        },
        totals: {
            attachments: items.length,
            storedBinary: items.filter((item) => item.category === 'stored_binary').length,
            summaryOnly: items.filter((item) => item.category === 'summary_only').length,
            archiveMatchCandidate: items.filter((item) => item.category === 'archive_match_candidate').length,
            ambiguous: items.filter((item) => item.category === 'ambiguous').length,
            unrecoverable: items.filter((item) => item.category === 'unrecoverable').length,
        },
        items,
    };
}
