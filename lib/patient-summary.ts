import type { Attachment, Checkup, ClinicalEntry, Diagnosis, Observation, Patient, ServicePrescription, ServicePrescriptionItem, Therapy } from '@/lib/db';
import { ALLERGY_SEVERITY_LABELS, patientAllergiesSchema } from './patient-allergies';
import { classifyObservationRange } from './observation-range';
import { deriveOpenLoops } from './patient-open-loops';
import { observationSeriesKey } from './patient-quadro';
import { projectTherapyRecordUpdates, recordDate, type projectVisitReference } from './patient-therapy-changes';
import {
    documentProvenance, readDocumentRefs, sourcesForRecord,
    type DocumentProvenance, type ProvenanceIndex, type SummaryRecordTable, type SummarySource, type SummarySources,
} from './patient-summary-provenance';
import { formatMeasureValue, resolveStaticTerminology } from './terminology';

export type { SummarySource, SummarySources } from './patient-summary-provenance';

export type SummarySectionId = 'da_sapere' | 'cambiato' | 'in_sospeso' | 'mancanti';

export type SummaryRowKind =
    | 'allergy' | 'problem' | 'therapy'
    | 'therapy_change' | 'new_value' | 'document' | 'derived'
    | 'checkup' | 'service_awaiting_report' | 'document_review' | 'series_without_recent_value'
    | 'missing';

export type SummaryRow = Readonly<{
    key: string;
    kind: SummaryRowKind;
    label: string;
    title: string;
    detail?: string;
    date: Date | null;
    flag?: 'alto' | 'basso';
    sources: SummarySources;
    children?: readonly SummaryRow[];
}>;

export type SummarySection = Readonly<{ id: SummarySectionId; title: string; rows: readonly SummaryRow[] }>;

export type PatientSummary = Readonly<{
    patientId: string;
    readAt: Date;
    lastVisit: Readonly<{ id: string; date: Date }> | null;
    sections: readonly [SummarySection, SummarySection, SummarySection, SummarySection];
}>;

export type PatientSummaryInput = Readonly<{
    patient: Pick<Patient, 'id' | 'allergies' | 'diagnoses'>;
    reference: ReturnType<typeof projectVisitReference>;
    readAt: Date;
    entries: readonly ClinicalEntry[] | null;
    therapies: readonly Therapy[] | null;
    observations: readonly Observation[] | null;
    checkups: readonly Checkup[] | null;
    attachments: readonly Attachment[] | null;
    servicePrescriptions: readonly ServicePrescription[] | null;
    servicePrescriptionItems: readonly ServicePrescriptionItem[] | null;
}>;

export const SUMMARY_SECTION_TITLES: Record<SummarySectionId, string> = {
    da_sapere: 'Da sapere subito',
    cambiato: 'Cambiato dall’ultima visita',
    in_sospeso: 'In sospeso',
    mancanti: 'Dati mancanti',
};

const REPORT_AWAITED = new Set<ServicePrescription['status']>(['prescribed', 'booked', 'performed']);
const CHANGE_RANK: Record<string, number> = { Sospesa: 0, Conclusa: 1, 'Fuori intervallo': 2, Aggiornata: 3, Avviata: 4, 'Valore nuovo': 5, Documento: 6 };
const PENDING_RANK: Partial<Record<SummaryRowKind, number>> = { checkup: 0, service_awaiting_report: 1, document_review: 2, series_without_recent_value: 3 };
const UNREAD_LABELS: Record<SummaryRecordTable, string> = {
    patients: 'Scheda paziente non letta', entries: 'Diario non letto', therapies: 'Terapie non lette', observations: 'Parametri non letti',
    checkups: 'Controlli non letti', service_prescriptions: 'Prestazioni non lette', prosthetic_prescriptions: 'Ausili non letti',
    attachments: 'Documenti non letti',
};

export function problemSummaryKey(diagnosis: Pick<Diagnosis, 'id' | 'system' | 'code'>): string {
    return `problem:${diagnosis.id ?? `${diagnosis.system}:${diagnosis.code}`}`;
}

export function therapySummaryKey(therapyId: string): string {
    return `therapy:${therapyId}`;
}

const time = (date: Date | null) => date?.getTime() ?? Number.NEGATIVE_INFINITY;
const compareText = (left: string, right: string) => left.localeCompare(right, 'it-IT', { sensitivity: 'base' }) || (left < right ? -1 : left > right ? 1 : 0);

function sources(first: SummarySource, rest: readonly SummarySource[] = []): SummarySources {
    return [first, ...rest];
}

function record(table: SummaryRecordTable, id: string, field?: 'allergies' | 'diagnoses'): SummarySource {
    return field ? { kind: 'record', table, id, field } : { kind: 'record', table, id };
}

function collection(table: SummaryRecordTable, patientId: string): SummarySource {
    return { kind: 'collection', table, patientId };
}

function missing(key: string, title: string, source: SummarySource): SummaryRow {
    return { key: `missing:${key}`, kind: 'missing', label: 'Manca', title, date: null, sources: sources(source) };
}

function entrySource(entryId: string | null | undefined, entries: readonly ClinicalEntry[] | null): SummarySource[] {
    if (!entryId || !entries?.some(entry => entry.id === entryId && !entry.deletedAt)) return [];
    return [record('entries', entryId)];
}

function knowNow(input: PatientSummaryInput, index: ProvenanceIndex) {
    const { patient } = input;
    const rows: SummaryRow[] = [];
    const absent: SummaryRow[] = [];
    const allergies = patient.allergies == null ? { success: true as const, data: [] } : patientAllergiesSchema.safeParse(patient.allergies);
    if (!allergies.success) absent.push(missing('allergies', 'Allergie non leggibili', record('patients', patient.id, 'allergies')));
    else if (allergies.data.length === 0) absent.push(missing('allergies', 'Allergie non registrate', record('patients', patient.id, 'allergies')));
    else {
        const sorted = [...allergies.data].sort((left, right) => compareText(left.substance, right.substance));
        rows.push(...sorted.map((allergy, position) => ({
            key: `allergy:${position}:${allergy.substance}`, kind: 'allergy' as const, label: 'Allergia', title: allergy.substance,
            detail: [allergy.reaction?.trim(), allergy.severity ? ALLERGY_SEVERITY_LABELS[allergy.severity] : undefined].filter(Boolean).join(' · ') || undefined,
            date: null, sources: sources(record('patients', patient.id, 'allergies')),
        })));
    }
    const diagnoses: Diagnosis[] = Array.isArray(patient.diagnoses) ? patient.diagnoses : [];
    if (diagnoses.length === 0) absent.push(missing('problems', 'Nessun problema registrato', record('patients', patient.id, 'diagnoses')));
    rows.push(...[...diagnoses].sort((left, right) => time(recordDate(right.date)) - time(recordDate(left.date))
        || compareText(left.description, right.description) || compareText(left.code, right.code)).map(diagnosis => {
        return {
            key: problemSummaryKey(diagnosis), kind: 'problem' as const, label: 'Problema', title: diagnosis.description, detail: diagnosis.code || undefined,
            date: recordDate(diagnosis.date),
            sources: sources(record('patients', patient.id, 'diagnoses'), [...entrySource(diagnosis.sourceEntryId, input.entries), ...(diagnosis.id ? sourcesForRecord(index, diagnosis.id) : [])]),
        };
    }));
    if (input.therapies) {
        const active = input.therapies.filter(therapy => therapy.patientId === patient.id && !therapy.deletedAt && therapy.status === 'active')
            .sort((left, right) => time(recordDate(right.startDate)) - time(recordDate(left.startDate)) || compareText(left.drugName, right.drugName) || compareText(left.id, right.id));
        if (active.length === 0) absent.push(missing('therapies', 'Nessuna terapia in corso registrata', collection('therapies', patient.id)));
        rows.push(...active.map(therapy => ({
            key: therapySummaryKey(therapy.id), kind: 'therapy' as const, label: 'In corso', title: therapy.drugName, detail: therapy.dosage?.trim() || undefined,
            date: recordDate(therapy.startDate),
            sources: sources(record('therapies', therapy.id), [...entrySource(therapy.sourceEntryId, input.entries), ...sourcesForRecord(index, therapy.id)]),
        })));
    }
    return { rows, absent };
}

function observationTitle(observation: Observation) {
    return resolveStaticTerminology(observation.codeSystem, observation.code)?.displayIt ?? observation.display;
}

function derivedRows(document: DocumentProvenance): SummaryRow[] {
    return document.derived.map(item => ({
        key: `derived:${document.attachmentId}:${item.factId}`, kind: 'derived' as const, label: item.kindLabel, title: item.title, date: null,
        sources: sources(item.source, [record(tableOf(item.target), item.recordId)]),
    }));
}

function tableOf(target: DocumentProvenance['derived'][number]['target']): SummaryRecordTable {
    if (target === 'patient_diagnoses' || target === 'patient_exemptions') return 'patients';
    return target;
}

function changedSinceVisit(input: PatientSummaryInput, index: ProvenanceIndex, visitDate: Date): SummaryRow[] {
    const { patient, readAt } = input;
    const inWindow = (date: Date | null): date is Date => date !== null && date > visitDate && date <= readAt;
    const rows: SummaryRow[] = [];
    for (const update of projectTherapyRecordUpdates(patient.id, input.therapies ?? [], readAt)) {
        if (!inWindow(update.date)) continue;
        rows.push({
            key: `therapy_change:${update.therapy.id}`, kind: 'therapy_change', label: update.label, title: update.therapy.drugName,
            detail: update.therapy.status === 'active' ? update.therapy.dosage?.trim() || undefined : undefined, date: update.date,
            sources: sources(record('therapies', update.therapy.id), sourcesForRecord(index, update.therapy.id)),
        });
    }
    const newDocuments = [...index.documents.values()].filter(document => inWindow(document.arrivedAt));
    const shownUnderDocument = new Set(newDocuments.flatMap(document => document.derived.filter(item => item.target === 'observations').map(item => item.recordId)));
    for (const observation of input.observations ?? []) {
        if (observation.patientId !== patient.id || observation.deletedAt || !inWindow(recordDate(observation.createdAt))) continue;
        const flag = classifyObservationRange(observation.value, observation.refLow, observation.refHigh) ?? undefined;
        if (!flag && shownUnderDocument.has(observation.id)) continue;
        rows.push({
            key: `new_value:${observation.id}`, kind: 'new_value', label: flag ? 'Fuori intervallo' : 'Valore nuovo', title: observationTitle(observation),
            detail: formatMeasureValue(observation.value, observation.unitCode), date: recordDate(observation.createdAt), flag,
            sources: sources(record('observations', observation.id), sourcesForRecord(index, observation.id)),
        });
    }
    for (const document of newDocuments) {
        const children = derivedRows(document);
        rows.push({
            key: `document:${document.attachmentId}`, kind: 'document', label: 'Documento', title: document.name, date: document.arrivedAt,
            sources: sources({ kind: 'document', attachmentId: document.attachmentId, name: document.name, page: null, step: null }),
            ...(children.length ? { children } : {}),
        });
    }
    return rows.sort((left, right) => time(right.date) - time(left.date)
        || (CHANGE_RANK[left.label] ?? 9) - (CHANGE_RANK[right.label] ?? 9) || compareText(left.title, right.title) || compareText(left.key, right.key));
}

function pending(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    const { patient, readAt } = input;
    const rows: SummaryRow[] = [];
    for (const checkup of input.checkups ?? []) {
        if (checkup.patientId !== patient.id || checkup.deletedAt || (checkup.status && checkup.status !== 'pending')) continue;
        rows.push({ key: `checkup:${checkup.id}`, kind: 'checkup', label: 'Controllo', title: checkup.title, date: recordDate(checkup.date), sources: sources(record('checkups', checkup.id)) });
    }
    for (const prescription of input.servicePrescriptions ?? []) {
        if (prescription.patientId !== patient.id || !REPORT_AWAITED.has(prescription.status) || prescription.reportReceivedAt) continue;
        rows.push({
            key: `service:${prescription.id}`, kind: 'service_awaiting_report', label: 'Senza referto', title: prescription.serviceName,
            date: recordDate(prescription.prescribedAt),
            sources: sources(record('service_prescriptions', prescription.id), sourcesForRecord(index, prescription.id, readDocumentRefs(prescription.documentRefs))),
        });
    }
    for (const document of index.documents.values()) {
        if (!document.pendingFacts) continue;
        rows.push({
            key: `document_review:${document.attachmentId}`, kind: 'document_review', label: 'Da rivedere', title: document.name,
            detail: document.pendingFacts === 1 ? '1 voce' : `${document.pendingFacts} voci`, date: document.arrivedAt,
            sources: sources({ kind: 'document', attachmentId: document.attachmentId, name: document.name, page: null, step: null }),
        });
    }
    const observations = (input.observations ?? []).filter(item => item.patientId === patient.id && !item.deletedAt);
    const loops = deriveOpenLoops({ items: [], observations: observations.map(item => ({ ...item })), now: readAt });
    for (const loop of loops) {
        if (loop.kind !== 'series_stalled') continue;
        const latest = observations.filter(item => item.codeSystem === loop.sourceRef.codeSystem && item.code === loop.sourceRef.code)
            .sort((left, right) => time(recordDate(right.observedAt)) - time(recordDate(left.observedAt)) || compareText(left.id, right.id))[0];
        if (!latest) continue;
        rows.push({
            key: `series:${observationSeriesKey(latest)}`, kind: 'series_without_recent_value', label: 'Serie interrotta', title: loop.label,
            detail: `ultima ${formatMeasureValue(latest.value, latest.unitCode)}`, date: recordDate(latest.observedAt),
            sources: sources(record('observations', latest.id)),
        });
    }
    return rows.sort((left, right) => (PENDING_RANK[left.kind] ?? 9) - (PENDING_RANK[right.kind] ?? 9)
        || time(left.date) - time(right.date) || compareText(left.title, right.title) || compareText(left.key, right.key));
}

export function projectPatientSummary(input: PatientSummaryInput): PatientSummary {
    const { patient, reference } = input;
    const index = documentProvenance(patient.id, input.attachments ?? []);
    const { rows: known, absent } = knowNow(input, index);
    const unread: SummaryRow[] = ([
        ['entries', input.entries], ['therapies', input.therapies], ['observations', input.observations], ['checkups', input.checkups],
        ['attachments', input.attachments], ['service_prescriptions', input.servicePrescriptions],
    ] as const).flatMap(([table, rows]) => rows === null ? [missing(`unread:${table}`, UNREAD_LABELS[table], collection(table, patient.id))] : []);
    const visit = reference.latest;
    const visitRows: SummaryRow[] = input.entries === null ? []
        : !visit ? [missing('visit', 'Nessuna visita registrata', collection('entries', patient.id))]
            : reference.undated ? [missing('visit_undated', 'Visite senza data di registrazione', collection('entries', patient.id))] : [];
    const changed = visit ? changedSinceVisit(input, index, visit.date) : [];
    return {
        patientId: patient.id,
        readAt: input.readAt,
        lastVisit: visit ? { id: visit.id, date: visit.date } : null,
        sections: [
            { id: 'da_sapere', title: SUMMARY_SECTION_TITLES.da_sapere, rows: known },
            { id: 'cambiato', title: SUMMARY_SECTION_TITLES.cambiato, rows: changed },
            { id: 'in_sospeso', title: SUMMARY_SECTION_TITLES.in_sospeso, rows: pending(input, index) },
            { id: 'mancanti', title: SUMMARY_SECTION_TITLES.mancanti, rows: [...absent, ...visitRows, ...unread] },
        ],
    };
}

const SECTION_ORDER: Record<SummarySectionId, 0 | 1 | 2 | 3> = { da_sapere: 0, cambiato: 1, in_sospeso: 2, mancanti: 3 };

export function summarySection(summary: PatientSummary, id: SummarySectionId): SummarySection {
    return summary.sections[SECTION_ORDER[id]];
}
