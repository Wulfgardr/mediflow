import type { Attachment } from '@/lib/db';
import {
    DOSSIER_FACT_KIND_LABELS, DOSSIER_FACT_TARGET, readDossierRecord,
    type DossierFact, type DossierRecord,
} from '@/lib/domain/documents/dossier-import';
import type { DocumentDecisionClassification } from '@/lib/domain/documents/document-decision';
import { recordDate } from './patient-therapy-changes';

export type SummaryRecordTable =
    | 'patients' | 'entries' | 'therapies' | 'observations' | 'checkups' | 'service_prescriptions' | 'prosthetic_prescriptions' | 'attachments';

export type SummaryPatientField = 'allergies' | 'diagnoses' | 'exemptions';
export type SummaryRecordSource = Readonly<{ kind: 'record'; table: SummaryRecordTable; id: string; field?: SummaryPatientField }>;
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

export type DocumentFactView = Readonly<{
    factId: string;
    kind: DossierFact['kind'];
    decision: DossierFact['decision'];
    negated: boolean;
    values: Readonly<Record<string, string>>;
    recordId: string | null;
    source: SummaryDocumentSource;
}>;

export type DocumentProvenance = Readonly<{
    attachmentId: string;
    name: string;
    arrivedAt: Date | null;
    documentDate: Date | null;
    classification: DocumentDecisionClassification | null;
    readable: boolean;
    dossier: boolean;
    derived: readonly DerivedRecord[];
    facts: readonly DocumentFactView[];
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

function isoDay(value: string): Date | null {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
    const date = new Date(`${value}T12:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? date : null;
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
        const dossier = record && record !== 'invalid' ? record : null;
        const facts = dossier ? dossier.facts : [];
        const views = dossier ? facts.map((fact): DocumentFactView => ({
            factId: fact.factId, kind: fact.kind, decision: fact.decision, negated: fact.negated, values: fact.values, recordId: fact.recordId ?? null,
            source: { kind: 'document', attachmentId: attachment.id, name: attachment.name, ...factLocation(dossier, fact) },
        })) : [];
        const derived = views.flatMap((view, position): DerivedRecord[] => {
            const fact = facts[position];
            if (!view.recordId || (view.decision !== 'accepted' && view.decision !== 'already_present')) return [];
            return [{ factId: view.factId, kind: view.kind, kindLabel: DOSSIER_FACT_KIND_LABELS[view.kind], target: DOSSIER_FACT_TARGET[view.kind],
                recordId: view.recordId, title: factTitle(fact), source: view.source }];
        });
        for (const item of derived) byRecord.set(item.recordId, [...(byRecord.get(item.recordId) ?? []), item.source]);
        documents.set(attachment.id, {
            attachmentId: attachment.id, name: attachment.name, arrivedAt: recordDate(attachment.createdAt),
            documentDate: dossier?.documentDate ? isoDay(dossier.documentDate.value) : null,
            classification: typeof dossier?.classification === 'string' ? dossier.classification : null,
            readable: record !== 'invalid', dossier: dossier !== null, derived, facts: views, pendingFacts: facts.filter(fact => fact.decision === 'pending').length,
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
