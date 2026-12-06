import type { Attachment } from '@/lib/db';
import {
    DOSSIER_FACT_KIND_LABELS, DOSSIER_FACT_TARGET, readDossierRecord,
    type DossierFact, type DossierRecord,
} from '@/lib/domain/documents/dossier-import';
import { recordDate } from './patient-therapy-changes';

export type SummaryRecordTable =
    | 'patients' | 'entries' | 'therapies' | 'observations' | 'checkups' | 'service_prescriptions' | 'prosthetic_prescriptions' | 'attachments';

export type SummaryRecordSource = Readonly<{ kind: 'record'; table: SummaryRecordTable; id: string; field?: 'allergies' | 'diagnoses' }>;
export type SummaryCollectionSource = Readonly<{ kind: 'collection'; table: SummaryRecordTable; patientId: string }>;
export type SummaryDocumentSource = Readonly<{ kind: 'document'; attachmentId: string; name: string; page: number | null; step: string | null }>;
export type SummarySource = SummaryRecordSource | SummaryCollectionSource | SummaryDocumentSource;
export type SummarySources = readonly [SummarySource, ...SummarySource[]];

export type DerivedRecord = Readonly<{
    factId: string;
    kind: DossierFact['kind'];
    kindLabel: string;
    target: (typeof DOSSIER_FACT_TARGET)[DossierFact['kind']];
    recordId: string;
    title: string;
    source: SummaryDocumentSource;
}>;

export type DocumentProvenance = Readonly<{
    attachmentId: string;
    name: string;
    arrivedAt: Date | null;
    readable: boolean;
    derived: readonly DerivedRecord[];
    pendingFacts: number;
}>;

export type ProvenanceIndex = Readonly<{
    documents: ReadonlyMap<string, DocumentProvenance>;
    byRecord: ReadonlyMap<string, readonly SummaryDocumentSource[]>;
}>;

const titleFields = ['drugName', 'display', 'description', 'serviceName', 'title', 'code', 'scaleName'] as const;

function factTitle(fact: DossierFact): string {
    for (const field of titleFields) {
        const value = fact.values[field]?.trim();
        if (value) return value;
    }
    return DOSSIER_FACT_KIND_LABELS[fact.kind];
}

function factLocation(record: DossierRecord, fact: DossierFact): { page: number | null; step: string | null } {
    if (fact.cdaEvidence) return { page: fact.cdaEvidence.page, step: fact.cdaEvidence.stepId };
    const paged = record.extraction.state === 'extracted' && record.extraction.unitBasis === 'pages';
    return { page: paged && fact.evidence ? fact.evidence.unit : null, step: null };
}

function readAttachmentDossier(attachment: Attachment): DossierRecord | null | 'invalid' {
    const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
    return read.status === 'present' ? read.record : read.status === 'invalid' ? 'invalid' : null;
}

export function documentProvenance(patientId: string, attachments: readonly Attachment[]): ProvenanceIndex {
    const documents = new Map<string, DocumentProvenance>();
    const byRecord = new Map<string, SummaryDocumentSource[]>();
    const ordered = attachments.filter(file => file.patientId === patientId)
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    for (const attachment of ordered) {
        const record = readAttachmentDossier(attachment);
        const facts = record && record !== 'invalid' ? record.facts : [];
        const derived = facts.flatMap((fact): DerivedRecord[] => {
            if (!fact.recordId || (fact.decision !== 'accepted' && fact.decision !== 'already_present') || record === null || record === 'invalid') return [];
            const source: SummaryDocumentSource = { kind: 'document', attachmentId: attachment.id, name: attachment.name, ...factLocation(record, fact) };
            return [{ factId: fact.factId, kind: fact.kind, kindLabel: DOSSIER_FACT_KIND_LABELS[fact.kind], target: DOSSIER_FACT_TARGET[fact.kind],
                recordId: fact.recordId, title: factTitle(fact), source }];
        });
        for (const item of derived) byRecord.set(item.recordId, [...(byRecord.get(item.recordId) ?? []), item.source]);
        documents.set(attachment.id, {
            attachmentId: attachment.id, name: attachment.name, arrivedAt: recordDate(attachment.createdAt),
            readable: record !== 'invalid', derived, pendingFacts: facts.filter(fact => fact.decision === 'pending').length,
        });
    }
    return { documents, byRecord };
}

export function readDocumentRefs(value: string | null | undefined): string[] {
    if (!value) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): string[] => {
        const attachmentId = item && typeof item === 'object' ? (item as { attachmentId?: unknown }).attachmentId : undefined;
        return typeof attachmentId === 'string' ? [attachmentId] : [];
    });
}

export function sourcesForRecord(index: ProvenanceIndex, recordId: string, referencedAttachments: readonly string[] = []): SummaryDocumentSource[] {
    const known = [...(index.byRecord.get(recordId) ?? [])];
    for (const attachmentId of referencedAttachments) {
        const document = index.documents.get(attachmentId);
        if (document && !known.some(source => source.attachmentId === attachmentId)) {
            known.push({ kind: 'document', attachmentId, name: document.name, page: null, step: null });
        }
    }
    return known;
}
