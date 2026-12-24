import type { Observation, ServicePrescription, ServicePrescriptionItem } from './db';
import { readDossierRecordPrescription, type DossierDocumentView, type DossierDraftSource } from './document-dossier-session';
import type { DocumentDecisionClassification } from './domain/documents/document-decision';
import type { DossierFact } from './domain/documents/dossier-import';
import { isLockedDataPlaceholder } from './locked-field-guard';

export type ReportWait = { id: string; version: number; name: string; requestedAt: string; reference?: string | undefined; loinc?: string | undefined; document?: string | undefined };
export type ReportWaits = { open: ReportWait[]; settled: ReportWait[] };
export type ReportDocument = {
    key: string; attachmentId?: string; classification: DocumentDecisionClassification; date: string | null; text: string | null;
    facts: readonly DossierFact[]; request: boolean;
};
export type ReportWaitProposal = { key: string; possible: ReportWait[]; preselected: boolean };
export type ReportWaitChoices = Readonly<Record<string, readonly string[]>>;

const AWAITED = new Set(['prescribed', 'booked', 'performed']);
const REPORTS = new Set<DocumentDecisionClassification>(['lab_report', 'imaging_report', 'specialist_report']);
const REQUEST_TEXT = /PROMEMORIA (?:PER L|DELLA|SPECIALISTICA|SISS)|INIZIALI DELL ASSISTITO|CODICE AUTENTICAZIONE|(?:TIPOLOGIA|PRIORITA)(?: DELLA)? PRESCRIZIONE/u;
const REPORT_CITED = /(?<!\b[Dd]ata (?:del )?)\breferto\b/gu;
const REPORT_TITLE = /(?<!\b(?:DATA|DA|DAL|DEL|DI|IL|AL|NEL|UN|CON|COME|VEDI|COPIA) )\bREFERTO\b(?! (?:PRECEDENT|ALLEGAT|DISPONIBIL|PRONT|ATTES|PREVIST|ON ?LINE|DAL? |DEL \d|IN |NON |ENTRO ))/u;
const REPORT_DATED = /\bDATA (?:DEL )?REFERT(?:O|AZIONE) \d/u;
const REPORT_BODY = new RegExp(`${REPORT_TITLE.source}|${REPORT_DATED.source}|\\b(?:ANAMNESI|ESAME OBIETTIVO|CONCLUSIONI)\\b`, 'u');
const OTHER_SHEET = /\b(?:PRENOTA|APPUNTAMENT|TICKET|RICEVUTA|FATTURA|RITIR|CONSEGN|SCARIC|PASSWORD|IMPEGNATIVA|PRESCRIV|SI PREGA|RICHIED[EO]\b|(?:DISPONIBILE|PRONTO) (?:DAL?|DOPO|ENTRO|IL)\b|(?:ACCETTAZIONE|RICHIESTA|PRESCRIZIONE)\b(?! (?:N |NR |NUMERO )?\d))/u;
const UNTITLED_SHEET = new RegExp(`${OTHER_SHEET.source}|\\b(?:ACCETTAZIONE|RICHIESTA|PRESCRIZIONE|QUESITO)\\b`, 'u');
const NEXT_STEPS = /\b(?:CONSIGLI|INDICAZION|CONCLUSION|PROSSIM|PROGRAMMA|PRESCRITT[AEIO]\b|RILASCIA|DA (?:ESEGUIRE|FARE|EFFETTUARE)\b|(?<!\bDI )CONTROLLO).*$/u;
const TO_CHECK = /\bQUESITO\b|\bREFERTO (?:PARZIALE|PROVVISORIO|PRELIMINARE)|\bSEGU(?:E|IRA) (?:REFERTO|DEFINITIV)|(?<!\b(?:TERAPI[AE]|TRATTAMENT[OI]|FARMAC[IO])(?: [A-Z]+)? )\bIN CORSO\b|\b(?:ANNULLAT|RINVIAT|INTERROTT)[AEIO]\b|\bRIPETERE IL PRELIEVO\b|\bNON (?:SI )?(?:E )?(?:STAT[AEIO] )?(?:ESEGUI|EFFETTUA|REFERTA|VALIDAT|IDONE|PERVENUT|PRESENTAT)/u;
const RECIPE_NUMBER = /^\d{3}[A-Z0-9]{2}\d{10}$/u;
const PRINTED_NUMBER = /\b\d{3}[A-Z0-9]{2} ?\d{10}\b/gu;
const LINKING_WORD = /^(?:CON|PER|DE(?:I|GLI|LL?[AEO]?))$/u;

const folded = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/gu, ' ').trim();
const plain = (text: string) => folded(text).toUpperCase();

export function reportWaitsOf(prescriptions: readonly ServicePrescription[], items: readonly ServicePrescriptionItem[], observations: readonly Observation[]): ReportWaits {
    const recipes = new Map(prescriptions.map(row => [row.id, row]));
    const resulted = new Set(observations.map(row => row.servicePrescriptionItemId));
    const waits: ReportWaits = { open: [], settled: [] };
    for (const item of items) {
        const recipe = recipes.get(item.prescriptionId);
        if (recipe) waits[AWAITED.has(item.status) && !resulted.has(item.id) ? 'open' : 'settled'].push({
            id: item.id, version: item.version, name: item.serviceName, requestedAt: recipe.prescribedAt.toLocaleDateString('sv-SE'),
            reference: recipe.requestReference, loinc: item.codeSystem === 'LOINC' ? item.serviceCode : undefined, document: item.reportDocumentId,
        });
    }
    const unreadable = [...waits.open, ...waits.settled].some(({ name, reference }) => isLockedDataPlaceholder(name) || isLockedDataPlaceholder(reference));
    return unreadable ? { ...waits, open: [] } : waits;
}

export function draftReport({ sha256, classificationResult, documentDate, text, facts, prescription }: DossierDraftSource): ReportDocument {
    return { key: sha256, classification: classificationResult, date: documentDate?.value ?? null, text, facts, request: prescription?.status === 'recognized' };
}

export function storedReport({ attachment, record, text, textVerified }: DossierDocumentView): ReportDocument {
    return { key: record.source.sha256, attachmentId: attachment.id, classification: record.classification, date: record.documentDate?.value ?? null,
        text: textVerified ? text : null, facts: record.facts, request: readDossierRecordPrescription(record)?.status === 'recognized' };
}

function possibleWaits(document: ReportDocument, { open, settled }: ReportWaits): Array<{ wait: ReportWait; strong: boolean }> {
    const { classification, date, text } = document;
    const requested = open.filter(wait => date !== null && wait.requestedAt <= date);
    if (!requested.length || !text || document.request || !REPORTS.has(classification)) return [];
    const content = folded(text).replace(REPORT_CITED, '').toUpperCase();
    const results = new Set(document.facts.filter(fact => fact.kind === 'observation' && fact.origin.startsWith('parser:')
        && !fact.negated && fact.decision !== 'rejected').map(fact => fact.values.code));
    const measured = classification === 'lab_report' && results.size > 0;
    const body = content.search(REPORT_BODY);
    const other = content.search(body < 0 && !measured ? UNTITLED_SHEET : OTHER_SHEET);
    if (REQUEST_TEXT.test(content) || (other >= 0 && (body < 0 || other < body))) return [];
    const numbers = new Set(content.match(PRINTED_NUMBER)?.map(number => number.replace(' ', '')));
    const certain = other < 0 && numbers.size < 2 && !TO_CHECK.test(plain(text)) && !(document.attachmentId && settled.some(wait => wait.document === document.attachmentId));
    const words = new Set(content.split(' '));
    const compact = content.replaceAll(' ', '');
    const start = measured || REPORT_DATED.test(content) ? 0 : content.search(REPORT_TITLE);
    const report = start < 0 ? '' : content.slice(start).replace(NEXT_STEPS, '').replaceAll(' ', '');
    const named = (wait: ReportWait) => {
        const name = plain(wait.name).split(' ').filter(word => word.length > 2 && !LINKING_WORD.test(word));
        return name.length > 0 && name.every(word => words.has(word));
    };
    const numbered = (wait: ReportWait, where = compact) => {
        const reference = plain(wait.reference ?? '').replaceAll(' ', '');
        return RECIPE_NUMBER.test(reference) && where.includes(reference);
    };
    const served = settled.filter(wait => numbered(wait));
    return requested.flatMap(wait => {
        const byNumber = numbered(wait), byName = named(wait), byResult = wait.loinc !== undefined && results.has(wait.loinc);
        const strong = certain && wait.requestedAt !== date && ((byResult && measured) || (numbered(wait, report) && (!served.length || (byName && !served.some(named)))));
        return byNumber || byName || byResult ? [{ wait, strong }] : [];
    });
}

export function matchReportWaits(documents: readonly ReportDocument[], waits: ReportWaits): ReportWaitProposal[] {
    const found = documents.map(document => ({ key: document.key, rows: possibleWaits(document, waits) }));
    return found.map(({ key, rows }) => ({
        key, possible: rows.map(row => row.wait),
        preselected: rows.length === 1 && rows.every(({ wait, strong }) => strong
            && found.filter(other => other.rows.some(row => row.wait.id === wait.id)).length === 1),
    }));
}

export const reportWaitRevision = ({ id, version }: ReportWait) => `${id}:${version}`;

export function chooseReportWaits(choices: ReportWaitChoices, key: string, picked: readonly string[]): ReportWaitChoices {
    return { ...Object.fromEntries(Object.entries(choices).map(([other, values]) => [other, values.filter(value => !picked.includes(value))])), [key]: picked };
}

export function chosenReportWaits(proposals: readonly ReportWaitProposal[], choices: ReportWaitChoices): Record<string, ReportWait[]> {
    return Object.fromEntries(proposals.map(({ key, possible, preselected }) =>
        [key, possible.filter(wait => choices[key]?.includes(reportWaitRevision(wait)) ?? preselected)]));
}

export function reportWaitLabel({ id, name, requestedAt, reference }: ReportWait, among: readonly ReportWait[] = [], year = new Date().getFullYear()): string {
    const [from, month, day] = requestedAt.split('-');
    const twin = reference && among.some(other => other.id !== id && other.name === name && other.requestedAt === requestedAt);
    return `${name}, chiesta il ${day}/${month}${Number(from) === year ? '' : `/${from}`}${twin ? `, ricetta ${reference}` : ''}`;
}
