import { z } from 'zod';
import { assessedVisit, type VisitAssessment } from './visit-assessment';
import type { Attachment, ClinicalEntry } from '@/lib/db';
import {
    DOSSIER_FACT_KIND_LABELS, DOSSIER_FACT_TARGET, preservationIsCurrent, readDossierRecord,
    type DossierFact, type DossierRecord,
} from '@/lib/domain/documents/dossier-import';
import type { DocumentDecisionClassification } from '@/lib/domain/documents/document-decision';
import { recordDate } from './patient-therapy-changes';

export type SummaryRecordTable =
    | 'patients' | 'entries' | 'therapies' | 'observations' | 'checkups' | 'service_prescriptions' | 'prosthetic_prescriptions' | 'attachments';

export type SummaryPatientField = 'allergies' | 'diagnoses' | 'exemptions';
export type SummaryRecordSource = Readonly<{ kind: 'record'; table: SummaryRecordTable; id: string; field?: SummaryPatientField; itemIds?: readonly string[]; assessmentLabel?: string }>;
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

type ItemKind = DossierFact['kind'] | 'scale';
export type ClinicalSource =
    | { kind: 'documento'; sha256: string; attachmentId: string; factId: string; page: number | null; step: string | null }
    | { kind: 'valutazione'; entryId: string }
    | ({ kind: 'consultazione_portale' } & Omit<NonNullable<VisitAssessment['portals']>[number], 'itemId'>)
    | { kind: 'sconosciuta' };

const modes = { presenza: 'in presenza', domicilio: 'a domicilio', remoto: 'da remoto', per_atti: 'per atti' };

export type ProvenanceIndex = Readonly<{
    sources(kind: ItemKind, id?: string): readonly ClinicalSource[];
    acts: ReadonlyMap<string, VisitAssessment>;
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

export function documentProvenance(patientId: string, attachments: readonly Attachment[], entries: readonly ClinicalEntry[] = []): ProvenanceIndex {
    const linked = new Map<string, ClinicalSource[]>();
    const acts = new Map<string, VisitAssessment>();
    const add = (key: string, source: ClinicalSource) => linked.set(key, [...(linked.get(key) ?? []), source]);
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
        for (const { kind, recordId, source, factId } of derived) {
            const key = kind + ':' + recordId;
            byRecord.set(key, [...(byRecord.get(key) ?? []), source]);
            if (dossier && preservationIsCurrent(dossier, attachment.currentness?.sourceRef)) add(key, {
                kind: 'documento', sha256: dossier.source.sha256, attachmentId: attachment.id, factId, page: source.page, step: source.step,
            });
        }
        documents.set(attachment.id, {
            attachmentId: attachment.id, name: attachment.name, arrivedAt: recordDate(attachment.createdAt),
            documentDate: dossier?.documentDate ? isoDay(dossier.documentDate.value) : null,
            classification: typeof dossier?.classification === 'string' ? dossier.classification : null,
            readable: record !== 'invalid', dossier: dossier !== null, derived, facts: views, pendingFacts: facts.filter(fact => fact.decision === 'pending').length,
        });
    }
    for (const entry of entries) {
        if (entry.patientId !== patientId || entry.deletedAt) continue;
        const visit = assessedVisit.safeParse(entry.metadata);
        if (!visit.success) continue;
        const { assessment, visitItems } = visit.data;
        if (assessment) acts.set(entry.id, assessment);
        for (const item of visitItems) {
            if (item.sourceEntryId !== entry.id) continue;
            const key = item.kind + ':' + item.id;
            add(key, { kind: 'valutazione', entryId: entry.id });
            for (const { itemId, ...portal } of assessment?.portals ?? []) {
                if (itemId === item.id) add(key, { kind: 'consultazione_portale', ...portal });
            }
        }
    }
    return { documents, byRecord, acts, sources: (kind, id) => (id && linked.get(kind + ':' + id)) || [{ kind: 'sconosciuta' }] };
}

export function readDocumentRefs(value: string | null | undefined): string[] {
    try {
        const refs = z.array(z.object({ attachmentId: z.string() }).nullable().catch(null));
        return refs.parse(JSON.parse(value ?? '[]')).flatMap(item => item ? [item.attachmentId] : []);
    } catch { return []; }
}

export function entrySource(index: ProvenanceIndex, kind: ItemKind, item: { id?: string; sourceEntryId?: string | null } | undefined, entries: readonly ClinicalEntry[] | null): SummaryRecordSource[] {
    const id = item?.sourceEntryId;
    if (!id || !entries?.some(entry => entry.id === id && !entry.deletedAt)) return [];
    const act = index.acts.get(id);
    const source = { kind: 'record', table: 'entries', id } as const;
    if (!act || !index.sources(kind, item.id).some(s => s.kind === 'valutazione' && s.entryId === id)) return [source];
    const portals = new Set(act.portals?.filter(p => p.itemId === item.id).map(p => p.portale));
    return [{ ...source, assessmentLabel: ['Valutazione ' + modes[act.mode], ...portals].join(' · ') }];
}

export function sourcesForRecord(index: ProvenanceIndex, kind: ItemKind | 'checkup', recordId: string, referencedAttachments: readonly string[] = []): SummaryDocumentSource[] {
    const known = [...(index.byRecord.get(kind + ':' + recordId) ?? [])];
    for (const attachmentId of referencedAttachments) {
        const document = index.documents.get(attachmentId);
        if (document && !known.some(source => source.attachmentId === attachmentId)) {
            known.push({ kind: 'document', attachmentId, name: document.name, page: null, step: null });
        }
    }
    return known;
}
