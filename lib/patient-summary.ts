import { attestationLabel, therapyLabel } from './clinical-attestation';
import { diagnosisHistory } from './diagnosis-decision';
import type {
    Attachment, Checkup, ClinicalEntry, Diagnosis, Observation, Patient, ProstheticPrescription, ServicePrescription, ServicePrescriptionItem, Therapy, VisitExemption,
} from '@/lib/db';
import { readEncryptedList } from './encrypted-list';
import { formatCountLabel } from './format-count';
import { allergyDetail, patientAllergiesSchema } from './patient-allergies';
import { classifyObservationRange } from './observation-range';
import { deriveOpenLoops } from './patient-open-loops';
import { observationSeriesKey } from './patient-quadro';
import { projectTherapyRecordUpdates, recordDate, type projectVisitReference } from './patient-therapy-changes';
import {
    documentProvenance, entrySource, readDocumentRefs, sourcesForRecord,
    type DocumentProvenance, type ProvenanceIndex, type SummaryRecordTable, type SummarySource, type SummarySources,
} from './patient-summary-provenance';
import { documentConflicts } from './patient-summary-conflicts';
import {
    dated, isoDay, prostheticDating, serviceDating, serviceState, therapyDating, SERVICE_STATE_LABELS,
    type SummaryDate, type SummaryDateGap, type SummaryDating,
} from './patient-summary-dates';
import {
    PRACTICE_DOCUMENT_CLASSES, SUMMARY_MOMENT_RULES, SUMMARY_SECTION_TITLES,
    type MissingTopic, type SummaryMoment, type SummarySectionId,
} from './patient-summary-moments';
import { formatMeasureValue, resolveStaticTerminology } from './terminology';

export type { SummarySource, SummarySources } from './patient-summary-provenance';
export type { SummaryDate, SummaryDateGap, SummaryDateRole } from './patient-summary-dates';
export type { SummaryMoment, SummaryMomentKind, SummarySectionId } from './patient-summary-moments';
export { SUMMARY_MOMENT_RULES, SUMMARY_SECTION_TITLES } from './patient-summary-moments';

export type SummaryRowKind =
    | 'allergy' | 'problem' | 'therapy' | 'exemption' | 'prosthetic'
    | 'conflict'
    | 'therapy_change' | 'new_value' | 'document' | 'derived'
    | 'latest_value' | 'service_report' | 'previous_value'
    | 'therapy_unverified' | 'checkup' | 'service_awaiting_report' | 'document_review' | 'series_without_recent_value'
    | 'missing';

export type SummaryRow = Readonly<{
    key: string;
    kind: SummaryRowKind;
    label: string;
    title: string;
    detail?: string;
    date: Date | null;
    dates: readonly SummaryDate[];
    gaps?: readonly SummaryDateGap[];
    flag?: 'alto' | 'basso';
    sources: SummarySources;
    children?: readonly SummaryRow[];
}>;

export type SummarySection = Readonly<{ id: SummarySectionId; title: string; rows: readonly SummaryRow[] }>;

export type PatientSummary = Readonly<{
    patientId: string;
    readAt: Date;
    moment: SummaryMoment;
    lastVisit: Readonly<{ id: string; date: Date }> | null;
    sections: readonly SummarySection[];
}>;

export type PatientSummaryInput = Readonly<{
    patient: Pick<Patient, 'id' | 'allergies' | 'diagnoses'> & Partial<Pick<Patient, 'exemptions' | 'exemptionDetails'>>;
    reference: ReturnType<typeof projectVisitReference>;
    readAt: Date;
    moment?: SummaryMoment;
    entries: readonly ClinicalEntry[] | null;
    therapies: readonly Therapy[] | null;
    observations: readonly Observation[] | null;
    checkups: readonly Checkup[] | null;
    attachments: readonly Attachment[] | null;
    servicePrescriptions: readonly ServicePrescription[] | null;
    servicePrescriptionItems: readonly ServicePrescriptionItem[] | null;
    prostheticPrescriptions?: readonly ProstheticPrescription[] | null;
}>;

const REPORT_AWAITED = new Set<ServicePrescription['status']>(['prescribed', 'booked', 'performed']);
const CHANGE_RANK: Record<string, number> = { Sospesa: 0, Conclusa: 1, 'Fuori intervallo': 2, Aggiornata: 3, Avviata: 4, Registrata: 4, 'Valore nuovo': 5, Documento: 6 };
const PENDING_RANK: Partial<Record<SummaryRowKind, number>> = { therapy_unverified: 0, checkup: 1, service_awaiting_report: 2, document_review: 3, series_without_recent_value: 4 };
const KNOWN_RANK: Partial<Record<SummaryRowKind, number>> = { allergy: 0, problem: 1, therapy: 2, exemption: 3, prosthetic: 4 };
const PROSTHETIC_STATUS_LABELS: Readonly<Record<Exclude<ProstheticPrescription['status'], 'cancelled'>, string>> = {
    draft: 'Bozza', prescribed: 'Prescritta', submitted: 'Inviata', authorized: 'Autorizzata', delivered: 'Consegnata', tested: 'Collaudata',
};
const UNREAD_LABELS: Record<SummaryRecordTable, string> = {
    patients: 'Scheda paziente non letta', entries: 'Diario non letto', therapies: 'Terapie non lette', observations: 'Parametri non letti',
    checkups: 'Controlli non letti', service_prescriptions: 'Prestazioni non lette', prosthetic_prescriptions: 'Ausili non letti',
    attachments: 'Documenti non letti',
};
const NO_DATES: SummaryDating = { date: null, dates: [] };
const CHART_OPENING: SummaryMoment = { kind: 'chart_opening' };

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

function record(table: SummaryRecordTable, id: string, field?: 'allergies' | 'diagnoses' | 'exemptions'): SummarySource {
    return field ? { kind: 'record', table, id, field } : { kind: 'record', table, id };
}

function collection(table: SummaryRecordTable, patientId: string): SummarySource {
    return { kind: 'collection', table, patientId };
}

function documentSource(document: Pick<DocumentProvenance, 'attachmentId' | 'name'>): SummarySource {
    return { kind: 'document', attachmentId: document.attachmentId, name: document.name, page: null, step: null };
}

type MissingRow = Readonly<{ topic: MissingTopic; row: SummaryRow }>;

function missing(topic: MissingTopic, key: string, title: string, source: SummarySource): MissingRow {
    return { topic, row: { key: `missing:${key}`, kind: 'missing', label: 'Manca', title, ...NO_DATES, sources: sources(source) } };
}

function documentDating(document: DocumentProvenance): SummaryDating {
    return dated([['arrivato', document.arrivedAt], ['datato', document.documentDate]]);
}

function liveObservations(input: PatientSummaryInput): Observation[] {
    return (input.observations ?? []).filter(item => item.patientId === input.patient.id && !item.deletedAt);
}

function observationTitle(observation: Observation) {
    return resolveStaticTerminology(observation.codeSystem, observation.code)?.displayIt ?? observation.display;
}

function observationValue(observation: Observation): { text: string; flag?: 'alto' | 'basso' } {
    const flag = classifyObservationRange(observation.value, observation.refLow, observation.refHigh) ?? undefined;
    return { text: formatMeasureValue(observation.value, observation.unitCode), ...(flag ? { flag } : {}) };
}

function bySeries(observations: readonly Observation[]): Map<string, Observation[]> {
    const series = Map.groupBy(observations.filter(item => recordDate(item.observedAt)), observationSeriesKey);
    for (const list of series.values()) list.sort((left, right) => time(recordDate(right.observedAt)) - time(recordDate(left.observedAt)) || compareText(left.id, right.id));
    return series;
}

function problemCode(diagnosis: Diagnosis, input: PatientSummaryInput) {
    try {
        const active = diagnosis.id && input.entries && diagnosisHistory(input.patient.id, diagnosis.id, input.entries).active;
        return active ? [diagnosis.code && 'Fonte ' + diagnosis.code, 'Adottato ICD-11 ' + active.code].filter(Boolean).join(' · ') : diagnosis.code || undefined;
    } catch (error) {
        if (error instanceof Error) return 'Valutazione non leggibile';
        throw error;
    }
}

function knowNow(input: PatientSummaryInput, index: ProvenanceIndex) {
    const { patient } = input;
    const rows: SummaryRow[] = [];
    const absent: MissingRow[] = [];
    const allergies = patientAllergiesSchema.safeParse(patient.allergies ?? []);
    if (!allergies.success) absent.push(missing('allergies', 'allergies', 'Allergie non leggibili', record('patients', patient.id, 'allergies')));
    else if (allergies.data.length === 0) absent.push(missing('allergies', 'allergies', 'Allergie non registrate', record('patients', patient.id, 'allergies')));
    else {
        const sorted = [...allergies.data].sort((left, right) => compareText(left.substance, right.substance));
        rows.push(...sorted.map((allergy, position) => ({
            key: `allergy:${allergy.id ?? position + ":" + allergy.substance}`, kind: 'allergy' as const, label: 'Allergia', title: allergy.substance,
            detail: allergyDetail(allergy) || undefined,
            ...NO_DATES, sources: sources({ kind: 'record', table: 'patients', id: patient.id, field: 'allergies', ...(allergy.id ? { itemIds: [allergy.id] } : {}) }),
        })));
    }
    const diagnoses = readEncryptedList<Diagnosis>(patient.diagnoses);
    if (!diagnoses) absent.push(missing('unread', 'unread:diagnoses', 'Problemi non letti', record('patients', patient.id, 'diagnoses')));
    else if (diagnoses.length === 0) absent.push(missing('problems', 'problems', 'Nessun problema registrato', record('patients', patient.id, 'diagnoses')));
    else rows.push(...[...diagnoses].sort((left, right) => time(recordDate(right.date)) - time(recordDate(left.date))
        || compareText(left.description, right.description) || compareText(left.code, right.code)).map(diagnosis => ({
        key: problemSummaryKey(diagnosis), kind: 'problem' as const, label: 'Problema', title: diagnosis.description, detail: [attestationLabel(diagnosis.attestation), problemCode(diagnosis, input)].filter(Boolean).join(' · ') || undefined,
        ...dated([['registrata', diagnosis.date]]),
        sources: sources(record('patients', patient.id, 'diagnoses'), [...entrySource(index, 'diagnosis', diagnosis, input.entries), ...(diagnosis.id ? sourcesForRecord(index, 'diagnosis', diagnosis.id) : [])]),
    })));
    if (input.therapies) {
        const active = input.therapies.filter(therapy => therapy.patientId === patient.id && !therapy.deletedAt && therapy.status === 'active')
            .sort((left, right) => time(recordDate(right.startDate)) - time(recordDate(left.startDate)) || compareText(left.drugName, right.drugName) || compareText(left.id, right.id));
        if (active.length === 0) absent.push(missing('therapies', 'therapies', 'Nessuna terapia in corso registrata', collection('therapies', patient.id)));
        rows.push(...active.map(therapy => {
            const documents = sourcesForRecord(index, 'therapy', therapy.id);
            return {
                key: therapySummaryKey(therapy.id), kind: 'therapy' as const, label: 'In corso', title: therapy.drugName, detail: [therapy.dosage?.trim(), therapyLabel(therapy)].filter(Boolean).join(' · ') || undefined,
                ...therapyDating(therapy, documents.length > 0),
                sources: sources(record('therapies', therapy.id), [...entrySource(index, 'therapy', therapy, input.entries), ...documents]),
            };
        }));
    }
    if (!readEncryptedList(patient.exemptions) || !readEncryptedList(patient.exemptionDetails)) absent.push(missing('unread', 'unread:exemptions', 'Esenzioni non lette', record('patients', patient.id, 'exemptions')));
    rows.push(...exemptionRows(input, index));
    if (input.prostheticPrescriptions === null) absent.push(missing('unread', 'unread:prosthetic_prescriptions', UNREAD_LABELS.prosthetic_prescriptions, collection('prosthetic_prescriptions', patient.id)));
    rows.push(...prostheticRows(input, index));
    return { rows, absent };
}

function exemptionRows(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    const { patient } = input;
    const details: VisitExemption[] = Array.isArray(patient.exemptionDetails) ? patient.exemptionDetails : [];
    const codes = new Set([...(Array.isArray(patient.exemptions) ? patient.exemptions : []), ...details.map(detail => detail.code)]
        .map(code => code.trim().toUpperCase()).filter(Boolean));
    return [...codes].sort(compareText).map(code => {
        const detail = details.filter(item => item.code.trim().toUpperCase() === code)
            .sort((left, right) => (left.startDate < right.startDate ? 1 : left.startDate > right.startDate ? -1 : compareText(left.id, right.id)))[0];
        return {
            key: `exemption:${detail?.id ?? code}`, kind: 'exemption' as const, label: 'Esenzione', title: detail?.description?.trim() || code,
            ...(detail?.description?.trim() ? { detail: code } : {}),
            ...dated([['decorrenza', detail ? new Date(`${detail.startDate}T12:00:00Z`) : null]], ['scadenza_non_registrata']),
            sources: sources(record('patients', patient.id, 'exemptions'), [...entrySource(index, 'exemption', detail, input.entries), ...(detail ? sourcesForRecord(index, 'exemption', detail.id) : [])]),
        };
    });
}

function prostheticRows(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    return (input.prostheticPrescriptions ?? [])
        .filter(item => item.patientId === input.patient.id && item.status !== 'cancelled')
        .sort((left, right) => time(recordDate(right.prescribedAt)) - time(recordDate(left.prescribedAt)) || compareText(left.id, right.id))
        .map(item => ({
            key: `prosthetic:${item.id}`, kind: 'prosthetic' as const, label: PROSTHETIC_STATUS_LABELS[item.status as Exclude<typeof item.status, 'cancelled'>] ?? 'Ausilio',
            title: item.description, ...(item.collaudoOutcome?.trim() ? { detail: item.collaudoOutcome.trim() } : {}),
            ...prostheticDating(item),
            sources: sources(record('prosthetic_prescriptions', item.id), [
                ...entrySource(index, 'prosthetic', item, input.entries), ...sourcesForRecord(index, 'prosthetic', item.id, readDocumentRefs(item.documentRefs)),
            ]),
        }));
}

type ConflictRow = Readonly<{ concept: 'therapy' | 'diagnosis'; attachmentId: string; row: SummaryRow }>;

function conflictRows(input: PatientSummaryInput, index: ProvenanceIndex): ConflictRow[] {
    const therapies = (input.therapies ?? []).filter(therapy => therapy.patientId === input.patient.id);
    const diagnoses: Diagnosis[] = Array.isArray(input.patient.diagnoses) ? input.patient.diagnoses : [];
    return documentConflicts(index, therapies, diagnoses).map(conflict => {
        const recordSide = conflict.record.kind === 'therapy'
            ? { source: record('therapies', conflict.record.therapy.id), date: recordDate(conflict.record.therapy.createdAt) }
            : { source: record('patients', input.patient.id, 'diagnoses'), date: recordDate(conflict.record.diagnosis.date) };
        return {
            concept: conflict.concept, attachmentId: conflict.document.attachmentId,
            row: {
                key: conflict.key, kind: 'conflict', label: conflict.concept === 'therapy' ? 'Terapia' : 'Problema', title: conflict.title,
                detail: `in scheda: ${conflict.recordText || 'senza dose'} · nel documento «${conflict.document.name}»: ${conflict.documentText}`,
                ...dated([['registrata', recordSide.date], ['datato', conflict.document.documentDate], ['arrivato', conflict.document.arrivedAt]]),
                sources: sources(recordSide.source, [conflict.source]),
            },
        };
    });
}

function derivedRows(input: PatientSummaryInput, document: DocumentProvenance): SummaryRow[] {
    const observations = new Map(liveObservations(input).map(item => [item.id, item]));
    const services = new Map((input.servicePrescriptions ?? []).map(item => [item.id, item]));
    return document.derived.map(item => {
        const base = {
            key: `derived:${document.attachmentId}:${item.factId}`, kind: 'derived' as const, label: item.kindLabel, title: item.title,
            sources: sources(item.source, [record(tableOf(item.target), item.recordId)]),
        };
        const observation = item.target === 'observations' ? observations.get(item.recordId) : undefined;
        if (observation) {
            const value = observationValue(observation);
            return { ...base, detail: value.text, ...(value.flag ? { flag: value.flag } : {}), ...dated([['misurata', observation.observedAt]]) };
        }
        const service = item.target === 'service_prescriptions' ? services.get(item.recordId) : undefined;
        const state = service ? serviceState(service) : null;
        if (service && state) return { ...base, label: `Prestazione ${SERVICE_STATE_LABELS[state].toLowerCase()}`, title: service.serviceName, ...serviceDating(service) };
        if (item.target === 'service_prescriptions') return { ...base, label: 'Prestazione', ...NO_DATES };
        return { ...base, ...NO_DATES };
    });
}

function tableOf(target: DocumentProvenance['derived'][number]['target']): SummaryRecordTable {
    return target === 'patient_diagnoses' || target === 'patient_exemptions' ? 'patients' : target;
}

function documentRow(input: PatientSummaryInput, document: DocumentProvenance): SummaryRow {
    const children = derivedRows(input, document);
    return {
        key: `document:${document.attachmentId}`, kind: 'document', label: 'Documento', title: document.name, ...documentDating(document),
        sources: sources(documentSource(document)), ...(children.length ? { children } : {}),
    };
}

function changedSinceVisit(input: PatientSummaryInput, index: ProvenanceIndex, visit: Readonly<{ id: string; date: Date }>, known: readonly SummaryRow[]): SummaryRow[] {
    const { patient, readAt } = input, visitDate = visit.date;
    const seen = recordDate(input.entries?.find(entry => entry.id === visit.id)?.date);
    const reportsAfter = seen && isoDay(seen) < isoDay(visitDate) ? seen : visitDate;
    const inWindow = (date: Date | null): date is Date => date !== null && date > visitDate && date <= readAt;
    const rows: SummaryRow[] = [];
    for (const update of projectTherapyRecordUpdates(patient.id, input.therapies ?? [], readAt)) {
        if (!inWindow(update.date)) continue;
        const knownRow = update.label === 'Registrata' ? known.find(row => row.key === therapySummaryKey(update.therapy.id)) : undefined;
        rows.push({
            key: `therapy_change:${update.therapy.id}`, kind: 'therapy_change', label: update.label, title: update.therapy.drugName,
            detail: update.therapy.status === 'active' ? update.therapy.dosage?.trim() || undefined : undefined,
            ...dated([['registrata', update.date], ['iniziata', knownRow?.dates.find(item => item.role === 'iniziata')?.at]], knownRow?.gaps),
            sources: sources(record('therapies', update.therapy.id), sourcesForRecord(index, 'therapy', update.therapy.id)),
        });
    }
    const newDocuments = [...index.documents.values()].filter(document => inWindow(document.arrivedAt));
    const shownUnderDocument = new Set(newDocuments.flatMap(document => document.derived.filter(item => item.target === 'observations').map(item => item.recordId)));
    for (const observation of liveObservations(input)) {
        const registered = recordDate(observation.createdAt);
        if (!inWindow(registered)) continue;
        const value = observationValue(observation);
        if (!value.flag && shownUnderDocument.has(observation.id)) continue;
        const measured = recordDate(observation.observedAt);
        rows.push({
            key: `new_value:${observation.id}`, kind: 'new_value', label: value.flag ? 'Fuori intervallo' : 'Valore nuovo', title: observationTitle(observation),
            detail: value.text, ...(value.flag ? { flag: value.flag } : {}),
            ...(measured && isoDay(measured) === isoDay(registered) ? dated([['misurata', measured]]) : dated([['registrata', registered], ['misurata', measured]])),
            sources: sources(record('observations', observation.id), sourcesForRecord(index, 'observation', observation.id)),
        });
    }
    for (const document of newDocuments) rows.push(documentRow(input, document));
    for (const row of reportRows(input, index)) {
        const date = resultDate(row);
        if (date && date > reportsAfter) rows.push({ ...row, key: `new_report:${row.key}`, date });
    }
    return rows.sort((left, right) => time(right.date) - time(left.date)
        || (CHANGE_RANK[left.label] ?? 9) - (CHANGE_RANK[right.label] ?? 9) || compareText(left.title, right.title) || compareText(left.key, right.key));
}

function serviceItems(input: PatientSummaryInput, prescription: ServicePrescription): ServicePrescriptionItem[] {
    return (input.servicePrescriptionItems ?? []).filter(item => item.patientId === input.patient.id && item.prescriptionId === prescription.id);
}
const written = (item: ServicePrescription | ServicePrescriptionItem) => item.outcomeNote?.trim();

const reported = (item: ServicePrescription | ServicePrescriptionItem) => serviceState(item) === 'refertata';

function serviceSources(index: ProvenanceIndex, prescription: ServicePrescription, items: readonly ServicePrescriptionItem[]) {
    return sources({ kind: 'record', table: 'service_prescriptions', id: prescription.id, itemIds: items.map(item => item.id) },
        sourcesForRecord(index, 'service_prescription', prescription.id, readDocumentRefs(prescription.documentRefs)));
}

function latestResults(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    const values: SummaryRow[] = [];
    for (const [key, list] of bySeries(liveObservations(input))) {
        const [latest, previous] = list;
        const value = observationValue(latest);
        const before = previous ? observationValue(previous) : null;
        values.push({
            key: `latest_value:${key}`, kind: 'latest_value', label: value.flag ? 'Fuori intervallo' : 'Ultimo valore', title: observationTitle(latest),
            detail: [value.text, before && previous ? `precedente ${before.text}${before.flag ? ` ${before.flag}` : ''} misurata il ${recordDate(previous.observedAt)!.toLocaleDateString('it-IT')}` : null]
                .filter(Boolean).join(' · '),
            ...(value.flag ? { flag: value.flag } : {}), ...dated([['misurata', latest.observedAt]]),
            sources: sources(record('observations', latest.id), [...(previous ? [record('observations', previous.id)] : []), ...sourcesForRecord(index, 'observation', latest.id)]),
        });
    }
    return [...values, ...reportRows(input, index)]
        .sort((left, right) => time(resultDate(right)) - time(resultDate(left)) || compareText(left.title, right.title) || compareText(left.key, right.key));
}

function reportRows(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    return (input.servicePrescriptions ?? []).filter(item => item.patientId === input.patient.id).flatMap(prescription => {
        const items = serviceItems(input, prescription), arrived = items.filter(reported), state = serviceState(prescription), shared = written(prescription);
        const reports = state === 'refertata' || (state && shared && !arrived.length) ? [{ report: prescription, state, note: shared, parts: items }]
            : arrived.map(item => ({ report: item, state: 'refertata' as const, note: [written(item) !== shared && written(item), shared && `esito della ricetta: ${shared}`].filter(Boolean).join(' · '), parts: [item] }));
        return reports.map(({ report, state, note, parts }): SummaryRow => ({
            key: `service_report:${report.id}`, kind: 'service_report', label: SERVICE_STATE_LABELS[state], title: report.serviceName,
            ...(note ? { detail: note } : {}), ...serviceDating({ ...report, prescribedAt: prescription.prescribedAt }),
            sources: serviceSources(index, prescription, parts),
        }));
    });
}

function resultDate(row: SummaryRow): Date | null {
    return row.dates.findLast(date => date.role === 'refertata' || date.role === 'eseguita')?.at ?? row.date;
}

function pending(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    const { patient, readAt } = input;
    const rows: SummaryRow[] = [];
    const unverified = (input.therapies ?? []).filter(therapy => therapy.patientId === patient.id && !therapy.deletedAt && therapy.status === 'unverified')
        .sort((left, right) => compareText(left.drugName, right.drugName) || compareText(left.id, right.id));
    const [first, ...rest] = unverified.map(therapy => record('therapies', therapy.id));
    if (first) rows.push({
        key: 'therapies_unverified', kind: 'therapy_unverified', label: 'Da verificare', title: formatCountLabel(unverified.length, 'terapia', 'terapie'),
        detail: unverified.map(therapy => therapy.drugName).join(', '), ...NO_DATES, sources: sources(first, rest),
    });
    for (const checkup of input.checkups ?? []) {
        if (checkup.patientId !== patient.id || checkup.deletedAt || (checkup.status && checkup.status !== 'pending')) continue;
        rows.push({
            key: `checkup:${checkup.id}`, kind: 'checkup', label: 'Controllo', title: checkup.title, ...dated([['previsto', checkup.date]]),
            sources: sources(record('checkups', checkup.id), sourcesForRecord(index, 'checkup', checkup.id)),
        });
    }
    for (const prescription of input.servicePrescriptions ?? []) {
        const state = serviceState(prescription);
        if (prescription.patientId !== patient.id || !REPORT_AWAITED.has(prescription.status) || prescription.reportReceivedAt || !state) continue;
        const items = serviceItems(input, prescription), reports = items.filter(reported).length;
        rows.push({
            key: `service:${prescription.id}`, kind: 'service_awaiting_report', label: SERVICE_STATE_LABELS[state], title: prescription.serviceName,
            detail: reports ? `${formatCountLabel(reports, 'referto', 'referti')} su ${items.filter(serviceState).length}` : written(prescription) ? 'esito scritto, referto non segnato' : 'senza referto', ...serviceDating(prescription),
            sources: serviceSources(index, prescription, items),
        });
    }
    for (const document of index.documents.values()) {
        if (!document.pendingFacts) continue;
        rows.push(reviewRow(document));
    }
    const observations = liveObservations(input);
    const loops = deriveOpenLoops({ items: [], observations: observations.map(item => ({ ...item })), now: readAt });
    for (const loop of loops) {
        if (loop.kind !== 'series_stalled') continue;
        const latest = observations.filter(item => item.codeSystem === loop.sourceRef.codeSystem && item.code === loop.sourceRef.code)
            .sort((left, right) => time(recordDate(right.observedAt)) - time(recordDate(left.observedAt)) || compareText(left.id, right.id))[0];
        if (!latest) continue;
        rows.push({
            key: `series:${observationSeriesKey(latest)}`, kind: 'series_without_recent_value', label: 'Serie interrotta', title: loop.label,
            detail: `ultima ${formatMeasureValue(latest.value, latest.unitCode)}`, ...dated([['misurata', latest.observedAt]]),
            sources: sources(record('observations', latest.id)),
        });
    }
    return rows.sort((left, right) => (PENDING_RANK[left.kind] ?? 9) - (PENDING_RANK[right.kind] ?? 9)
        || time(left.date) - time(right.date) || compareText(left.title, right.title) || compareText(left.key, right.key));
}

function reviewRow(document: DocumentProvenance): SummaryRow {
    return {
        key: `document_review:${document.attachmentId}`, kind: 'document_review', label: 'Da rivedere', title: document.name,
        detail: document.pendingFacts === 1 ? '1 voce' : `${document.pendingFacts} voci`, ...documentDating(document),
        sources: sources(documentSource(document)),
    };
}

function arrivedDocument(input: PatientSummaryInput, index: ProvenanceIndex, attachmentId: string) {
    const document = index.documents.get(attachmentId);
    if (!document) return { rows: [] as SummaryRow[], absent: [missing('document', `document:${attachmentId}`, 'Documento non trovato nella scheda', collection('attachments', input.patient.id))] };
    const absent = document.dossier ? [] : [missing('document', `document:${attachmentId}`, document.readable ? 'Documento non ancora letto' : 'Documento non leggibile', documentSource(document))];
    const rows: SummaryRow[] = [documentRow(input, document)];
    const series = bySeries(liveObservations(input));
    const derivedObservations = new Set(document.derived.filter(item => item.target === 'observations').map(item => item.recordId));
    for (const list of series.values()) {
        for (const [position, observation] of list.entries()) {
            if (!derivedObservations.has(observation.id)) continue;
            const previous = list.slice(position + 1).find(item => !derivedObservations.has(item.id));
            if (!previous) continue;
            const value = observationValue(previous);
            rows.push({
                key: `previous_value:${observation.id}`, kind: 'previous_value', label: 'Valore precedente', title: observationTitle(previous),
                detail: value.text, ...(value.flag ? { flag: value.flag } : {}), ...dated([['misurata', previous.observedAt]]),
                sources: sources(record('observations', previous.id), sourcesForRecord(index, 'observation', previous.id)),
            });
        }
    }
    if (document.pendingFacts) rows.push(reviewRow(document));
    return { rows, absent };
}

function practiceDocuments(input: PatientSummaryInput, index: ProvenanceIndex): SummaryRow[] {
    return [...index.documents.values()]
        .filter(document => (document.classification && PRACTICE_DOCUMENT_CLASSES.has(document.classification))
            || document.facts.some(fact => fact.kind === 'invalidity' || fact.kind === 'prosthetic'))
        .map(document => documentRow(input, document))
        .sort((left, right) => time(right.date) - time(left.date) || compareText(left.title, right.title));
}

export function projectPatientSummary(given: PatientSummaryInput): PatientSummary {
    const input = given.servicePrescriptionItems ? given : { ...given, servicePrescriptions: null };
    const { patient, reference } = input;
    const moment = input.moment ?? CHART_OPENING;
    const rule = SUMMARY_MOMENT_RULES[moment.kind];
    const index = documentProvenance(patient.id, input.attachments ?? [], input.entries ?? []);
    const { rows: known, absent } = knowNow(input, index);
    const unread = ([
        ['entries', input.entries], ['therapies', input.therapies], ['observations', input.observations], ['checkups', input.checkups],
        ['attachments', input.attachments], ['service_prescriptions', input.servicePrescriptions],
    ] as const).flatMap(([table, rows]) => rows === null ? [missing('unread', `unread:${table}`, UNREAD_LABELS[table], collection(table, patient.id))] : []);
    const visit = reference.latest;
    const visitRows = input.entries === null ? []
        : reference.undated ? [missing('visit', 'visit_undated', 'Visite senza una data di registrazione valida', collection('entries', patient.id))]
            : !visit ? [missing('visit', 'visit', 'Nessuna visita registrata', collection('entries', patient.id))] : [];
    const conflicts = conflictRows(input, index).filter(row => rule.conflicts === 'all'
        || (rule.conflicts === 'therapy' && row.concept === 'therapy')
        || (rule.conflicts === 'document' && moment.kind === 'new_document' && row.attachmentId === moment.attachmentId));
    const arrived = moment.kind === 'new_document' ? arrivedDocument(input, index, moment.attachmentId) : null;
    const allowedKnown = new Set<SummaryRowKind>(rule.known);
    const allowedPending = new Set<SummaryRowKind>(rule.pending);
    const allowedMissing = new Set<MissingTopic>(rule.missing);
    const build: Record<SummarySectionId, () => readonly SummaryRow[]> = {
        da_chiarire: () => conflicts.map(conflict => conflict.row),
        da_sapere: () => known.filter(row => allowedKnown.has(row.kind)).sort((left, right) => (KNOWN_RANK[left.kind] ?? 9) - (KNOWN_RANK[right.kind] ?? 9)),
        cambiato: () => visit ? changedSinceVisit(input, index, visit, known) : [],
        risultati: () => latestResults(input, index),
        documento: () => arrived?.rows ?? [],
        documenti: () => practiceDocuments(input, index),
        in_sospeso: () => pending(input, index).filter(row => allowedPending.has(row.kind)),
        mancanti: () => [...absent, ...(arrived?.absent ?? []), ...visitRows, ...unread]
            .filter(item => allowedMissing.has(item.topic)).map(item => item.row),
    };
    return {
        patientId: patient.id,
        readAt: input.readAt,
        moment,
        lastVisit: visit ? { id: visit.id, date: visit.date } : null,
        sections: rule.sections.map(id => ({ id, title: SUMMARY_SECTION_TITLES[id], rows: build[id]() })),
    };
}

export function summarySection(summary: PatientSummary, id: SummarySectionId): SummarySection {
    return summary.sections.find(section => section.id === id) ?? { id, title: SUMMARY_SECTION_TITLES[id], rows: [] };
}
