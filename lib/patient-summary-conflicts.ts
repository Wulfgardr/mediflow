import type { Diagnosis, Therapy } from '@/lib/db';
import { AGENT_DOSAGE_NOT_STATED, THERAPY_NOT_RECENT } from './agent-visit-review-labels';
import { sameDosage, withoutThousands } from './domain/documents/dossier-clinical-equality';
import type { DocumentFactView, DocumentProvenance, ProvenanceIndex, SummaryDocumentSource } from './patient-summary-provenance';

export type SummaryConflict = Readonly<{
    key: string;
    concept: 'therapy' | 'diagnosis';
    title: string;
    recordText: string;
    documentText: string;
    record: Readonly<{ kind: 'therapy'; therapy: Therapy } | { kind: 'diagnosis'; diagnosis: Diagnosis }>;
    document: DocumentProvenance;
    source: SummaryDocumentSource;
}>;

const COMPARABLE = new Set<DocumentFactView['decision']>(['pending', 'accepted', 'already_present']);
const code = (value: string | null | undefined) => value?.replace(/\s+/gu, '').toUpperCase() || null;
const THERAPY_STATUS: Readonly<Record<string, Therapy['status']>> = { active: 'active', unverified: 'unverified', suspended: 'suspended', completed: 'completed' };
const STATUS_TEXT: Readonly<Record<Therapy['status'], string>> = { active: 'in corso', unverified: 'da verificare', suspended: 'sospesa', completed: 'conclusa' };

function sameTherapy(fact: DocumentFactView, therapy: Therapy): boolean {
    const atc = code(fact.values.atc);
    const aic = code(fact.values.aic);
    return Boolean((atc && atc === code(therapy.atc)) || (aic && aic === code(therapy.aic)));
}

function therapyDisagreement(fact: DocumentFactView, therapy: Therapy): string | null {
    if (fact.negated) return 'non in uso';
    const factDose = fact.values.dosage?.trim();
    const factStatus = fact.values.temporality?.endsWith(THERAPY_NOT_RECENT) ? undefined : THERAPY_STATUS[fact.values.status ?? ''];
    const parts: string[] = [];
    if (factDose && factDose !== AGENT_DOSAGE_NOT_STATED && !sameDosage(withoutThousands(factDose), withoutThousands(therapy.dosage))) parts.push(factDose);
    if (factStatus && factStatus !== therapy.status) parts.push(STATUS_TEXT[factStatus]);
    return parts.length ? parts.join(', ') : null;
}

function therapyRecordText(therapy: Therapy): string {
    return [therapy.dosage?.trim(), STATUS_TEXT[therapy.status]].filter(Boolean).join(', ');
}

export function documentConflicts(index: ProvenanceIndex, therapies: readonly Therapy[], diagnoses: readonly Diagnosis[]): SummaryConflict[] {
    const conflicts: SummaryConflict[] = [];
    for (const document of index.documents.values()) {
        for (const fact of document.facts) {
            if (!COMPARABLE.has(fact.decision)) continue;
            if (fact.kind === 'therapy') {
                for (const therapy of therapies) {
                    if (therapy.deletedAt || therapy.id === fact.recordId || !sameTherapy(fact, therapy)) continue;
                    const documentText = therapyDisagreement(fact, therapy);
                    if (!documentText) continue;
                    conflicts.push({
                        key: `conflict:therapy:${therapy.id}:${document.attachmentId}:${fact.factId}`, concept: 'therapy', title: therapy.drugName,
                        recordText: therapyRecordText(therapy), documentText, record: { kind: 'therapy', therapy }, document, source: fact.source,
                    });
                }
            }
            if (fact.kind === 'diagnosis' && fact.negated) {
                const factCode = code(fact.values.code);
                for (const diagnosis of diagnoses) {
                    if (!factCode || code(diagnosis.code) !== factCode || (diagnosis.id && diagnosis.id === fact.recordId)) continue;
                    conflicts.push({
                        key: `conflict:diagnosis:${diagnosis.id ?? diagnosis.code}:${document.attachmentId}:${fact.factId}`, concept: 'diagnosis',
                        title: diagnosis.description, recordText: diagnosis.code, documentText: 'esclusa',
                        record: { kind: 'diagnosis', diagnosis }, document, source: fact.source,
                    });
                }
            }
        }
    }
    return conflicts.sort((left, right) => left.title.localeCompare(right.title, 'it-IT', { sensitivity: 'base' }) || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}
