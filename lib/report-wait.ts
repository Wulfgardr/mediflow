import type { DocumentDecisionClassification } from './domain/documents/document-decision';
import type { DossierFact } from './domain/documents/dossier-import';

export type ReportWait = { id: string; version: number; name: string; requestedAt: string; reference?: string | undefined; loinc?: string | undefined; document?: string | undefined };
export type ReportDocument = {
    key: string; classification: DocumentDecisionClassification; date: string | null; text: string | null;
    facts: readonly DossierFact[]; request: boolean;
};
export type ReportWaitProposal = { key: string; possible: ReportWait[]; preselected: boolean };
export type ReportWaitChoices = Readonly<Record<string, readonly string[]>>;

const REPORTS = new Set<DocumentDecisionClassification>(['lab_report', 'imaging_report', 'specialist_report']);
const REQUEST_TEXT = /PROMEMORIA (?:PER L|DELLA|SPECIALISTICA|SISS)|INIZIALI DELL ASSISTITO|CODICE AUTENTICAZIONE|(?:TIPOLOGIA|PRIORITA)(?: DELLA)? PRESCRIZIONE/u;
const RECIPE_NUMBER = /^\d{3}[A-Z0-9]{2}\d{10}$/u;
const LINKING_WORD = /^(?:CON|PER|DE(?:I|GLI|LL?[AEO]?))$/u;

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/[^A-Z0-9]+/gu, ' ').trim();

function possibleWaits(document: ReportDocument, waits: readonly ReportWait[]): Array<{ wait: ReportWait; strong: boolean }> {
    const { date, text } = document;
    const requested = waits.filter(wait => date !== null && wait.requestedAt <= date);
    if (!requested.length || !text || document.request || !REPORTS.has(document.classification)) return [];
    const content = plain(text);
    if (REQUEST_TEXT.test(content)) return [];
    const words = new Set(content.split(' '));
    const compact = content.replaceAll(' ', '');
    const results = new Set(document.facts.filter(fact => fact.kind === 'observation' && fact.origin.startsWith('parser:')
        && !fact.negated && fact.decision !== 'rejected').map(fact => fact.values.code));
    return requested.flatMap(wait => {
        const reference = plain(wait.reference ?? '').replaceAll(' ', '');
        const numbered = RECIPE_NUMBER.test(reference) && compact.includes(reference);
        const strong = (numbered && content.includes('REFERT')) || (wait.loinc !== undefined && results.has(wait.loinc));
        const name = plain(wait.name).split(' ').filter(word => word.length > 2 && !LINKING_WORD.test(word));
        return strong || numbered || (name.length > 0 && name.every(word => words.has(word))) ? [{ wait, strong }] : [];
    });
}

export function matchReportWaits(documents: readonly ReportDocument[], waits: readonly ReportWait[]): ReportWaitProposal[] {
    const found = documents.map(document => ({ key: document.key, rows: possibleWaits(document, waits) }));
    return found.map(({ key, rows }) => ({
        key, possible: rows.map(row => row.wait),
        preselected: rows.length === 1 && rows.every(({ wait, strong }) => strong
            && found.filter(other => other.rows.some(row => row.wait.id === wait.id)).length === 1),
    }));
}

export const reportWaitRevision = ({ id, version }: ReportWait) => `${id}:${version}`;

export function chosenReportWaits(proposals: readonly ReportWaitProposal[], choices: ReportWaitChoices): Record<string, ReportWait[]> {
    return Object.fromEntries(proposals.map(({ key, possible, preselected }) =>
        [key, possible.filter(wait => choices[key]?.includes(reportWaitRevision(wait)) ?? preselected)]));
}

export function reportWaitLabel({ name, requestedAt }: ReportWait, year = new Date().getFullYear()): string {
    const [from, month, day] = requestedAt.split('-');
    return `${name}, chiesta il ${day}/${month}${Number(from) === year ? '' : `/${from}`}`;
}
