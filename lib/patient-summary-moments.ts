import type { DocumentDecisionClassification } from '@/lib/domain/documents/document-decision';

export type SummarySectionId = 'da_chiarire' | 'da_sapere' | 'cambiato' | 'risultati' | 'documento' | 'documenti' | 'in_sospeso' | 'mancanti';

export const SUMMARY_SECTION_TITLES: Readonly<Record<SummarySectionId, string>> = {
    da_chiarire: 'Da chiarire',
    da_sapere: 'Da sapere subito',
    cambiato: 'Cambiato dall’ultima visita',
    risultati: 'Ultimi risultati',
    documento: 'Documento arrivato',
    documenti: 'Documenti per la pratica',
    in_sospeso: 'In sospeso',
    mancanti: 'Dati mancanti',
};

export type SummaryMoment =
    | Readonly<{ kind: 'chart_opening' }>
    | Readonly<{ kind: 'visit_start' }>
    | Readonly<{ kind: 'renewal' }>
    | Readonly<{ kind: 'practice' }>
    | Readonly<{ kind: 'new_document'; attachmentId: string }>;

export type SummaryMomentKind = SummaryMoment['kind'];

export type KnownKind = 'allergy' | 'problem' | 'therapy' | 'exemption' | 'prosthetic';
export type ConflictScope = 'all' | 'therapy' | 'document';
export type MissingTopic = 'allergies' | 'problems' | 'therapies' | 'visit' | 'unread' | 'document';
export type PendingKind = 'therapy_unverified' | 'checkup' | 'service_awaiting_report' | 'document_review' | 'series_without_recent_value';

export type SummaryMomentRule = Readonly<{
    name: string;
    sections: readonly SummarySectionId[];
    known: readonly KnownKind[];
    conflicts: ConflictScope;
    pending: readonly PendingKind[];
    missing: readonly MissingTopic[];
}>;

const ALL_KNOWN: readonly KnownKind[] = ['allergy', 'problem', 'therapy', 'exemption', 'prosthetic'];
const ALL_PENDING: readonly PendingKind[] = ['therapy_unverified', 'checkup', 'service_awaiting_report', 'document_review', 'series_without_recent_value'];
const OPENING: SummaryMomentRule = {
    name: 'Apertura della scheda',
    sections: ['da_chiarire', 'da_sapere', 'cambiato', 'risultati', 'in_sospeso', 'mancanti'],
    known: ALL_KNOWN, conflicts: 'all', pending: ALL_PENDING, missing: ['allergies', 'problems', 'therapies', 'visit', 'unread'],
};

export const SUMMARY_MOMENT_RULES: Readonly<Record<SummaryMomentKind, SummaryMomentRule>> = {
    chart_opening: OPENING,
    visit_start: { ...OPENING, name: 'Inizio della visita' },
    renewal: {
        name: 'Rinnovo di una terapia o di un piano',
        sections: ['da_chiarire', 'da_sapere', 'risultati', 'in_sospeso', 'mancanti'],
        known: ['allergy', 'therapy', 'exemption'], conflicts: 'therapy', pending: ['therapy_unverified', 'service_awaiting_report', 'series_without_recent_value'],
        missing: ['allergies', 'therapies', 'unread'],
    },
    practice: {
        name: 'Pratica di invalidità o di protesica',
        sections: ['da_chiarire', 'da_sapere', 'risultati', 'documenti', 'mancanti'],
        known: ['problem', 'therapy', 'exemption', 'prosthetic'], conflicts: 'all', pending: [],
        missing: ['problems', 'therapies', 'unread'],
    },
    new_document: {
        name: 'Arrivo di un documento nuovo',
        sections: ['documento', 'da_chiarire', 'da_sapere', 'risultati', 'in_sospeso', 'mancanti'],
        known: ALL_KNOWN, conflicts: 'document', pending: ALL_PENDING, missing: ['document', 'allergies', 'problems', 'therapies', 'unread'],
    },
};

export const PRACTICE_DOCUMENT_CLASSES: ReadonlySet<DocumentDecisionClassification> = new Set([
    'specialist_report', 'imaging_report', 'exemption_document', 'prosthetic_prescription',
]);
