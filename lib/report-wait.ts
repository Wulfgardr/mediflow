import type { Observation, ServicePrescription, ServicePrescriptionItem } from './db';
import { readDossierRecordPrescription, type DossierDocumentView, type DossierDraftSource } from './document-dossier-session';
import type { DocumentDecisionClassification } from './domain/documents/document-decision';
import type { DossierFact } from './domain/documents/dossier-import';
import { isLockedDataPlaceholder } from './locked-field-guard';

export type ReportWait = { id: string; version: number; name: string; requestedAt: string; reference?: string | undefined; loinc?: string | undefined; documents?: string[] | undefined };
export type ReportWaits = { open: ReportWait[]; settled: ReportWait[] };
export type ReportDocument = { key: string; classification: DocumentDecisionClassification; date: string | null; text: string | null; facts: readonly DossierFact[]; request: boolean };
export type ReportWaitProposal = { key: string; possible: ReportWait[] };
export type ReportWaitChoices = Readonly<Record<string, string>>;

const AWAITED = new Set(['prescribed', 'booked', 'performed']);
const REPORTS = new Set<DocumentDecisionClassification>(['lab_report', 'imaging_report', 'specialist_report']);
const LINKING = new Set(('A AD AI AGLI AL ALL ALLA ALLE ALLO CON DA DAGLI DAI DAL DALL DALLA DALLE DALLO DEGLI DEI DEL DELL DELLA DELLE DELLO DI E ED GLI IL IN L LA LE LO'
    + ' NEGLI NEI NEL NELL NELLA NELLE NELLO PER SU SUGLI SUI SUL SULL SULLA SULLE SULLO').split(' '));
const wordsOf = (text?: string | null): string[] => (text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().match(/[A-Z0-9]+/gu) ?? [];

export function reportWaitsOf(prescriptions: readonly ServicePrescription[], items: readonly ServicePrescriptionItem[], observations: readonly Observation[]): ReportWaits {
    const recipes = new Map(prescriptions.map(row => [row.id, row]));
    const resulted = new Set(observations.map(row => row.servicePrescriptionItemId));
    const waits: ReportWaits = { open: [], settled: [] };
    for (const item of items) {
        const recipe = recipes.get(item.prescriptionId);
        if (recipe) waits[AWAITED.has(item.status) && !resulted.has(item.id) ? 'open' : 'settled'].push({ id: item.id, version: item.version, name: item.serviceName,
            requestedAt: recipe.prescribedAt.toLocaleDateString('sv-SE'), reference: recipe.requestReference,
            loinc: item.codeSystem === 'LOINC' ? item.serviceCode : undefined, documents: item.reportDocumentIds });
    }
    const unreadable = [...waits.open, ...waits.settled].some(({ name, reference }) => isLockedDataPlaceholder(name) || isLockedDataPlaceholder(reference));
    return unreadable ? { ...waits, open: [] } : waits;
}

export const draftReport = ({ sha256, classificationResult, documentDate, text, facts, prescription }: DossierDraftSource): ReportDocument =>
    ({ key: sha256, classification: classificationResult, date: documentDate?.value ?? null, text, facts, request: prescription?.status === 'recognized' });
export const storedReport = ({ record, text, textVerified }: DossierDocumentView): ReportDocument => ({ key: record.source.sha256, classification: record.classification,
    date: record.documentDate?.value ?? null, text: textVerified ? text : null, facts: record.facts, request: readDossierRecordPrescription(record)?.status === 'recognized' });

export function matchReportWaits({ key, classification, date, text, facts, request }: ReportDocument, open: readonly ReportWait[]): ReportWaitProposal {
    if (date === null || request || !REPORTS.has(classification)) return { key, possible: [] };
    const words = wordsOf(text), printed = words.join('');
    const results = facts.filter(fact => fact.kind === 'observation' && !fact.negated && fact.decision !== 'rejected').map(fact => fact.values.code);
    const evidence = ({ name, reference, loinc }: ReportWait) => {
        const number = wordsOf(reference).join(''), named = wordsOf(name).filter((word, index, all) => index === all.length - 1 || !LINKING.has(word));
        return [/^\d{3}[A-Z0-9]{2}\d{10}$/u.test(number) && printed.includes(number), loinc !== undefined && results.includes(loinc),
            named.length > 0 && named.every(word => words.includes(word))].indexOf(true);
    };
    return { key, possible: open.filter(wait => wait.requestedAt <= date && evidence(wait) >= 0).sort((a, b) => evidence(a) - evidence(b)) };
}

export const reportWaitRevision = ({ id, version }: ReportWait) => `${id}:${version}`;
export const chosenReportWaits = ({ key, possible }: ReportWaitProposal, choices: ReportWaitChoices) => possible.filter(wait => choices[reportWaitRevision(wait)] === key);

export function reportWaitLabel({ id, name, requestedAt, reference }: ReportWait, among: readonly ReportWait[] = [], year = new Date().getFullYear()): string {
    const [from, month, day] = requestedAt.split('-');
    const twin = reference && among.some(other => other.id !== id && other.name === name && other.requestedAt === requestedAt);
    return `${name}, chiesta il ${day}/${month}${Number(from) === year ? '' : `/${from}`}${twin ? `, ricetta ${reference}` : ''}`;
}
