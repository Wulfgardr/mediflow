/**
 * Estrazione preparata per il dossier (ADR 0176). Solo proposte: questo modulo non scrive.
 *
 * Una estrazione preparata è un file JSON prodotto fuori da MediFlow (la skill
 * `mediflow-dossier-import`) che, per ogni fonte riconosciuta dallo sha256 dei byte,
 * propone paziente, fatti clinici con una citazione testuale e una sintesi. MediFlow la
 * tratta come dato non fidato:
 *
 * - la fonte si abbina solo per sha256, mai per nome;
 * - la citazione (almeno tre parole) si cerca nel testo che MediFlow stessa ha estratto;
 *   in lettura approssimata ogni parola può differire al più di una lettera, i numeri mai;
 * - i campi clinici del fatto (farmaco e dose, esame, valore e unità, descrizione, codici)
 *   si controllano sul passo del documento trovato, non sulla citazione proposta;
 * - i testi descrittivi passano solo se sono passi del documento; una riformulazione e la
 *   sintesi restano a una decisione esplicita del medico;
 * - LOINC/UCUM solo dal catalogo locale; date solo ISO, mai future; una terapia «in corso»
 *   di un documento non recente torna storica;
 * - il codice fiscale dell'estrazione serve solo a raggruppare: non entra nel controllo
 *   d'identità, che resta sui codici letti da MediFlow.
 */

import { patientDisplayName } from '../../patient-identity';
import { clinicalFactContext, clinicalSentence, clinicalTokens, contextReview, isHistoricalTherapy, legacyPreparedFamily, legacyPreparedNegation, structuredContextApplies, type ClinicalContext } from './clinical-context-lexicon';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';
import { catalogObservationCode } from './dossier-sections';
import { anchorTabularQuote } from './dossier-tabular-quote';
import { sameClinicalText, parseClinicalQuantity, sameClinicalValue, sameDosage } from './dossier-clinical-equality';
import { isWhoCheckCode } from '../../reference-data/icd11-who-code-check-contract';
import {
    DOSSIER_FACT_TARGET, dossierFactBlockers, dossierFactId, dossierServiceItems, latestAppliedOutcome, unitText,
    type DossierEvidence, type DossierFact, type DossierFactAssessment, type DossierFactKind, type DossierRecord, type DossierUnit,
} from './dossier-import';
import { isRecord } from '../../is-record';

export const DOSSIER_PREPARED_SCHEMA = 'mediflow.dossier_prepared_extraction.v1' as const;
/** Limite del file letto dal browser. */
export const DOSSIER_PREPARED_MAX_BYTES = 20 * 1024 * 1024;
/** Una terapia «in corso» vale solo per documenti recenti rispetto all'importazione. */
export const PREPARED_ACTIVE_THERAPY_MAX_AGE_DAYS = 120;

export interface PreparedPatient { taxCode?: string; lastName?: string; firstName?: string; birthDate?: string }
export interface PreparedFactInput { kind: DossierFactKind; values: Record<string, string>; quote?: string; hasDiagnosisCodeProposal?: true }
export interface PreparedCoverage { pages: number | null; unreadablePages: number[]; complete: boolean; note: string }
export interface PreparedSource {
    sha256: string;
    fileName: string;
    patient: PreparedPatient | null;
    documentDate: string | null;
    documentType: string;
    summary: { title: string; text: string; date: string } | null;
    facts: PreparedFactInput[];
    coverage: PreparedCoverage;
}
export interface PreparedExtraction { schema: typeof DOSSIER_PREPARED_SCHEMA; preparedAt: string; preparedBy: string; sources: PreparedSource[] }

export type PreparedParseResult = { ok: true; value: PreparedExtraction; warnings: string[] } | { ok: false; error: string };

/** Campi ammessi per tipo: il resto viene scartato. I qualificatori sono comuni a tutti. */
const FIELDS: Record<DossierFactKind, readonly string[]> = {
    diagnosis: ['description', 'code', 'system', 'date'],
    exemption: ['code'],
    therapy: ['drugName', 'activePrinciple', 'dosage', 'status', 'startDate', 'endDate', 'aic', 'atc'],
    observation: ['display', 'value', 'unit', 'code', 'unitCode', 'refText', 'refLow', 'refHigh', 'observedAt'],
    service_prescription: ['serviceName', 'items', 'category', 'priority', 'prescribedAt', 'requestReference', 'clinicalQuestion'],
    prosthetic: ['description', 'isoCode', 'category', 'status', 'prescribedAt'],
    reported_scale: ['scaleName', 'scaleTotal', 'scaleMax', 'date', 'text'],
    invalidity: ['title', 'date', 'text', 'percentage', 'allowance'],
    anamnesis: ['title', 'date', 'text'], assessment: ['title', 'date', 'text'], imaging_report: ['title', 'date', 'text'],
    care_context: ['title', 'date', 'text'], document_entry: ['title', 'date', 'text'],
};
const QUALIFIERS = ['subject', 'temporality', 'certainty'] as const;
const DATE_FIELDS = new Set(['date', 'startDate', 'endDate', 'observedAt', 'prescribedAt', 'birthDate']);
/** Testi descrittivi: verificabili solo se il testo proposto è un passo del documento. */
const NARRATIVE = new Set<DossierFactKind>(['anamnesis', 'assessment', 'imaging_report', 'care_context', 'document_entry', 'invalidity']);
const NARRATIVE_TITLES: Partial<Record<DossierFactKind, string>> = {
    anamnesis: 'Anamnesi da documento', assessment: 'Valutazione da documento', imaging_report: 'Referto di imaging',
    care_context: 'Contesto assistenziale da documento', invalidity: 'Invalidità da documento', document_entry: 'Passo del documento',
};
export const PREPARED_MIN_QUOTE_WORDS = 3;
export const PREPARED_MIN_QUOTE_CHARS = 12;

export const PREPARED_CHECK_LABELS = {
    verified: 'Citazione e valori trovati nel testo del documento',
    approximate: 'Citazione e valori trovati, con una lettera diversa in qualche parola (lettura OCR)',
    not_found: 'Citazione non trovata nel testo del documento: verifica prima di accettare',
    value_missing: 'Il passaggio non conferma tutti i valori proposti',
    status_conflict: 'Il passo parla di sospensione o interruzione ma la proposta è «in corso»: verifica prima di accettare',
    subject_conflict: 'Il passo si riferisce a un familiare: verifica a chi appartiene prima di accettare',
    short_quote: 'Citazione troppo breve per essere verificata: verifica sull’originale',
    paraphrase: 'Testo riformulato, non un passo del documento: leggilo prima di accettare',
    no_text: 'Testo del documento non disponibile in MediFlow: verifica sull’originale',
    no_quote: 'Proposta senza citazione: verifica sull’originale',
    summary: 'Sintesi dell’estrazione preparata: testo non verificabile, si accetta solo leggendola',
} as const;
export type PreparedCheck = keyof typeof PREPARED_CHECK_LABELS;

const SHA256 = /^[a-f0-9]{64}$/u;
const ISO = /^\d{4}-\d{2}-\d{2}$/u;
const str = (value: unknown, max = 20000): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function validIso(value: string): boolean {
    if (!ISO.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// ---------------------------------------------------------------------------
// Lettura del file
// ---------------------------------------------------------------------------

export function parsePreparedExtraction(json: string, diagnosisCodes: 'document-and-proposal' | 'document-only' = 'document-and-proposal'): PreparedParseResult {
    let parsed: unknown;
    try { parsed = JSON.parse(json); } catch { return { ok: false, error: 'Il file non è JSON valido.' }; }
    if (!isRecord(parsed) || parsed.schema !== DOSSIER_PREPARED_SCHEMA || !Array.isArray(parsed.sources)) {
        return { ok: false, error: `Il file non è un’estrazione preparata (${DOSSIER_PREPARED_SCHEMA}).` };
    }
    const warnings: string[] = [];
    const sources: PreparedSource[] = [];
    const seen = new Set<string>();
    parsed.sources.forEach((raw, index) => {
        if (!isRecord(raw)) { warnings.push(`Fonte ${index + 1}: formato non valido, ignorata.`); return; }
        const sha256 = str(raw.sha256).toLowerCase();
        if (!SHA256.test(sha256)) { warnings.push(`Fonte ${index + 1}: sha256 mancante o non valido, ignorata.`); return; }
        if (seen.has(sha256)) { warnings.push(`Fonte ${index + 1}: sha256 ripetuto, ignorata.`); return; }
        seen.add(sha256);
        const patientRaw = isRecord(raw.patient) ? raw.patient : null;
        const patient: PreparedPatient | null = patientRaw ? {
            taxCode: str(patientRaw.taxCode, 16).toUpperCase() || undefined,
            lastName: str(patientRaw.lastName, 120) || undefined,
            firstName: str(patientRaw.firstName, 120) || undefined,
            birthDate: validIso(str(patientRaw.birthDate, 10)) ? str(patientRaw.birthDate, 10) : undefined,
        } : null;
        const documentDate = validIso(str(raw.documentDate, 10)) ? str(raw.documentDate, 10) : null;
        const summaryRaw = isRecord(raw.summary) ? raw.summary : null;
        const summaryText = summaryRaw ? str(summaryRaw.text) : '';
        const summary = summaryText ? { title: str(summaryRaw!.title, 200) || 'Sintesi del documento', text: summaryText,
            date: validIso(str(summaryRaw!.date, 10)) ? str(summaryRaw!.date, 10) : documentDate ?? '' } : null;
        const facts: PreparedFactInput[] = [];
        (Array.isArray(raw.facts) ? raw.facts : []).forEach((item, factIndex) => {
            if (!isRecord(item) || typeof item.kind !== 'string' || !Object.hasOwn(DOSSIER_FACT_TARGET, item.kind) || !isRecord(item.values)) {
                warnings.push(`Fonte ${index + 1}, fatto ${factIndex + 1}: tipo o valori non validi, ignorato.`); return;
            }
            const kind = item.kind as DossierFactKind;
            const rawValues = item.values;
            const values: Record<string, string> = {};
            for (const field of [...FIELDS[kind], ...QUALIFIERS]) {
                const value = str(rawValues[field]);
                if (value) values[field] = value;
            }
            const hasDiagnosisCodeProposal = diagnosisCodes === 'document-and-proposal' && kind === 'diagnosis'
                && ['proposedCode', 'proposedSystem', 'codeStatus'].some((field) => Object.hasOwn(rawValues, field));
            if (hasDiagnosisCodeProposal) {
                const code = str(rawValues.proposedCode);
                if (str(rawValues.proposedSystem) === 'ICD-11' && str(rawValues.codeStatus) === 'proposto' && isWhoCheckCode(code) && !/[&/]/u.test(code)) {
                    values.proposedCode = code;
                } else {
                    warnings.push(`Fonte ${index + 1}, fatto ${factIndex + 1}: proposta di codice ICD-11 non valida, ignorata.`);
                }
            }
            facts.push({ kind, values, quote: str(item.quote, 600) || undefined, ...(hasDiagnosisCodeProposal ? { hasDiagnosisCodeProposal: true } : {}) });
        });
        const coverageRaw = isRecord(raw.coverage) ? raw.coverage : {};
        const pages = Number.isSafeInteger(coverageRaw.pages) && (coverageRaw.pages as number) > 0 ? coverageRaw.pages as number : null;
        const unreadablePages = Array.isArray(coverageRaw.unreadablePages)
            ? coverageRaw.unreadablePages.filter((page): page is number => Number.isSafeInteger(page) && (page as number) > 0) : [];
        sources.push({
            sha256, fileName: str(raw.fileName, 400), patient, documentDate, documentType: str(raw.documentType, 80), summary, facts,
            coverage: { pages, unreadablePages, complete: coverageRaw.complete === true && unreadablePages.length === 0, note: str(coverageRaw.note, 2000) },
        });
    });
    return { ok: true, value: { schema: DOSSIER_PREPARED_SCHEMA, preparedAt: str(parsed.preparedAt, 40), preparedBy: str(parsed.preparedBy, 120), sources }, warnings };
}
/**
 * Chiave di raggruppamento per paziente: CF valido, altrimenti cognome, nome e nascita.
 * Vale solo ciò che MediFlow legge nel testo del documento: un CF o un nome proposti
 * dall'estrazione e non scritti nel documento non raggruppano la fonte sotto quel paziente.
 */
export function preparedPatientKey(patient: PreparedPatient | null, text: string | null): string | null {
    if (!patient || !text) return null;
    const written = preparedTokens(text).map((token) => token.text);
    const inText = (value: string | undefined) => {
        const wanted = preparedTokens(value ?? '').map((token) => token.text);
        return wanted.length > 0 && contiguous(written, wanted) >= 0;
    };
    if (patient.taxCode && isValidItalianTaxCodeChecksum(patient.taxCode)) {
        if (new RegExp(`(?:^|[^A-Z0-9])${patient.taxCode}(?:[^A-Z0-9]|$)`, 'u').test(text.toUpperCase())) return `cf:${patient.taxCode}`;
    }
    const name = [patient.lastName, patient.firstName].map((part) => (part ?? '').toLocaleLowerCase('it-IT').replace(/\s+/gu, ' ').trim());
    if (name[0] && name[1] && inText(patient.lastName) && inText(patient.firstName)) return `nome:${name[0]}|${name[1]}|${patient.birthDate ?? ''}`;
    return null;
}

export function preparedPatientLabel(patient: PreparedPatient | null): string {
    if (!patient) return '';
    return [patientDisplayName(patient), patient.taxCode, patient.birthDate].filter(Boolean).join(' · ');
}


// ---------------------------------------------------------------------------
// Citazioni: confronto per parole, sugli offset del testo conservato
// ---------------------------------------------------------------------------

type Token = ReturnType<typeof clinicalTokens>[number];

export function preparedTokens(text: string): Token[] {
    return clinicalTokens(text);
}

function withinOneEdit(a: string, b: string): boolean {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0; let j = 0; let edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i += 1; j += 1; continue; }
        edits += 1;
        if (edits > 1) return false;
        if (a.length > b.length) i += 1; else if (b.length > a.length) j += 1; else { i += 1; j += 1; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Esatta, oppure (lettura approssimata) una lettera di differenza in una parola di almeno cinque lettere senza cifre. */
function sameWord(doc: string, wanted: string, approximate: boolean): boolean {
    if (doc === wanted) return true;
    if (!approximate || /[0-9]/u.test(doc) || /[0-9]/u.test(wanted) || wanted.length < 5 || doc.length < 5) return false;
    return withinOneEdit(doc, wanted);
}

export interface PreparedAnchor { evidence: DossierEvidence; match: 'exact' | 'approximate'; words: string[] }

export function quoteLongEnough(quote: string): boolean {
    return preparedTokens(quote).length >= PREPARED_MIN_QUOTE_WORDS && quote.replace(/[^\p{L}\p{N}]/gu, '').length >= PREPARED_MIN_QUOTE_CHARS;
}

/**
 * Trova la citazione nel testo, unità per unità. Esatta per parole; altrimenti ogni parola
 * deve coincidere o differire al più di una lettera (parole lunghe, mai numeri), con non
 * più di una parola diversa ogni sei. Una citazione troppo breve non si cerca.
 */
export function anchorPreparedQuote(text: string, units: readonly DossierUnit[], quote: string): PreparedAnchor | null {
    if (!quoteLongEnough(quote)) return null;
    const wanted = preparedTokens(quote).map((token) => token.text);
    const allowed = Math.max(1, Math.floor(wanted.length / 6));
    let best: { unit: DossierUnit; from: number; tokens: Token[]; differences: number } | null = null;
    for (const unit of units) {
        const tokens = preparedTokens(unitText(text, unit));
        for (let start = 0; start + wanted.length <= tokens.length; start += 1) {
            let differences = 0; let ok = true;
            for (let k = 0; k < wanted.length && ok; k += 1) {
                const doc = tokens[start + k].text;
                if (doc === wanted[k]) continue;
                if (sameWord(doc, wanted[k], true)) differences += 1; else ok = false;
            }
            if (!ok || differences > allowed) continue;
            if (!best || differences < best.differences) best = { unit, from: start, tokens, differences };
            if (differences === 0) break;
        }
        if (best?.differences === 0) break;
    }
    if (best?.differences === 0) {
        const body = unitText(text, best.unit);
        const first = best.tokens[best.from]; const last = best.tokens[best.from + wanted.length - 1];
        return { match: 'exact', words: best.tokens.slice(best.from, best.from + wanted.length).map((token) => token.text),
            evidence: { unit: best.unit.index, start: first.start, end: last.end, excerpt: body.slice(first.start, last.end).replace(/\s+/gu, ' ').trim() } };
    }
    const tabular = anchorTabularQuote(text, units, quote);
    if (tabular) return { match: tabular.match, words: tabular.words, evidence: tabular.evidence };
    if (!best) return null;
    const body = unitText(text, best.unit);
    const first = best.tokens[best.from]; const last = best.tokens[best.from + wanted.length - 1];
    return { match: 'approximate', words: best.tokens.slice(best.from, best.from + wanted.length).map((token) => token.text),
        evidence: { unit: best.unit.index, start: first.start, end: last.end, excerpt: body.slice(first.start, last.end).replace(/\s+/gu, ' ').trim() } };
}

const words = (value: string | undefined) => preparedTokens(value ?? '').map((token) => token.text);
const isNumber = (word: string) => /^[0-9]/u.test(word);
/** Cifre non ASCII (frazioni, apici, numeri romani Unicode): nel testo di MediFlow non diventano numeri. */
const FOREIGN_DIGITS = /[^\P{N}0-9]/u;
const DOSAGE_NOT_STATED = 'non indicata nel documento';
const RECHECKED_KINDS = new Set<DossierFactKind>(['therapy', 'observation', 'service_prescription']);
const VALUE_PREFIX = /^[ \t|:*]*(?:(?:pari a|di)[ \t]+)?((?:[<>]=?|[≤≥=])?[ \t]*[+−-]?[ \t]*)$/iu;
const BOUND = String.raw`-?\d+(?:[.,]\d+)?`;
const REFERENCE_RANGE = new RegExp(
    String.raw`^[ \t|]*(?:(?:con\s+)?(?:intervallo|range|valori?)\s+di\s+riferimento\s*[:=]?\s*)?\(?(?<range>(?<low>${BOUND})\s*[-–−]\s*(?<high>${BOUND})|(?<operator>[<>]=?|[≤≥])\s*(?<bound>${BOUND}))(?![\d.,]\d|[\p{L}\p{N}])`, 'iu',
);
const RANGE_LABEL = /^[ \t|]*(?:con\s+)?(?:intervallo|range|valori?)\s+di\s+riferimento\b/iu;
const PRIORITY = /\bpriorit[àa]\s*[:.=]?\s*\(?([UBDP])\)?(?![\p{L}\p{N}])/giu;
const ALTERNATIVE_PRIORITY = /^\s*(?:[/|,]|\b(?:o|oppure|e)\b)\s*\(?[UBDP]\b/iu;

function therapyStartWritten(values: Readonly<Record<string, string>>, body: string, start: number, end: number): boolean {
    if (!values.startDate) return true;
    const tokens = preparedTokens(body.slice(start, end));
    const drug = words(values.drugName);
    const afterDrug = contiguous(tokens.map(token => token.text), drug);
    if (!drug.length || afterDrug < 0) return false;
    const first = tokens[afterDrug - drug.length];
    if (!first) return false;
    const drugStart = start + first.start;
    const date = values.startDate.split('-').reverse().join('/');
    const prefix = /\bdal[ \t]+(\d{2}\/\d{2}\/\d{4})[ \t]+(?:in terapia|prescrivo)[ \t]+$/iu.exec(body.slice(Math.max(0, drugStart - 48), drugStart));
    if (prefix?.[1] === date) return true;
    const dose = words(values.dosage);
    if (!dose.length || !dose.every((word, index) => tokens[afterDrug + index]?.text === word)) return false;
    const last = tokens[afterDrug + dose.length - 1];
    if (!last) return false;
    const doseEnd = start + last.end;
    if (/[;!?\n]/u.test(body.slice(drugStart, doseEnd))) return false;
    const suffix = /^[ \t]+(?:dal|inizio)[ \t]+(\d{2}\/\d{2}\/\d{4})\b/iu.exec(body.slice(doseEnd, doseEnd + 32));
    return suffix?.[1] === date;
}

function therapyDosageWritten(values: Readonly<Record<string, string>>, quoted: string): boolean {
    const tokens = preparedTokens(quoted);
    const drug = words(values.drugName);
    const afterDrug = contiguous(tokens.map(token => token.text), drug);
    if (!drug.length || afterDrug < 0) return false;
    const dose = words(values.dosage);
    const firstNumber = tokens.findIndex((token, index) => index >= afterDrug && token.numeric);
    if (values.dosage === DOSAGE_NOT_STATED) return firstNumber < 0;
    const from = contiguous(tokens.map(token => token.text), dose, afterDrug) - dose.length;
    const first = tokens[from];
    const last = tokens[from + dose.length - 1];
    if (!dose.length || !first || !last || from < afterDrug) return false;
    const before = quoted.slice(tokens[afterDrug - 1].end, first.start);
    const after = quoted.slice(last.end).trimStart();
    return !/[,;\n]|[.!?](?=\s)|[+−<>≤≥±-]\s*$/u.test(before)
        && (firstNumber < 0 || firstNumber >= from)
        && sameDosage(values.dosage, quoted.slice(first.start, last.end))
        && (!last.numeric || !/^[\p{L}\p{N}/%+−±-]/u.test(after));
}

export function dossierObservationFieldsWritten(values: Readonly<Record<string, string>>, body: string, start: number, end: number): boolean {
    const quoted = body.slice(start, end);
    const tokens = preparedTokens(quoted);
    const from = contiguous(tokens.map(token => token.text), words(values.display));
    const quantity = tokens.find((token, index) => index >= from && token.numeric);
    if (from < 1 || !quantity || !parseClinicalQuantity(values.value)) return false;
    const prefix = VALUE_PREFIX.exec(quoted.slice(tokens[from - 1].end, quantity.start));
    if (!prefix) return false;
    const sign = prefix[1].replace(/[ \t]/gu, '').replace('−', '-');
    const sourceValue = `${sign}${quantity.text}`;
    if (!sameClinicalValue(values.value, sourceValue)) return false;
    const tail = body.slice(start + quantity.end).split('\n', 1)[0];
    const printed = tail.replace(/^[ \t]*(?:\*{1,2}(?=\s))?[ \t|]*/u, '');
    const unit = values.unit?.trim();
    if (unit && (!printed.startsWith(unit) || /^[\p{L}\p{N}/^*%]/u.test(printed.slice(unit.length)))) return false;
    const afterUnit = printed.slice(unit?.length ?? 0);
    const range = REFERENCE_RANGE.exec(afterUnit);
    if (!range?.groups) return !RANGE_LABEL.test(afterUnit) && !values.refLow && !values.refHigh && !values.refText;
    const { low, high, operator, bound, range: written } = range.groups;
    const sourceLow = low ?? (operator?.startsWith('>') || operator === '≥' ? bound : undefined);
    const sourceHigh = high ?? (operator?.startsWith('<') || operator === '≤' ? bound : undefined);
    const rangeEnd = start + quantity.end + tail.length - afterUnit.length + range[0].length;
    return rangeEnd <= end
        && sameClinicalValue(values.refLow, sourceLow) && sameClinicalValue(values.refHigh, sourceHigh)
        && (!values.refText || sameClinicalText(values.refText, written));
}

function servicePrescriptionWritten(values: Readonly<Record<string, string>>, quoted: string): boolean {
    const priorities = [...quoted.matchAll(PRIORITY)];
    if (!priorities.length && values.priority) return false;
    if (priorities.some(match => match[1].toUpperCase() !== values.priority
        || ALTERNATIVE_PRIORITY.test(quoted.slice(match.index + match[0].length)))) return false;
    const tokens = preparedTokens(quoted);
    const passage = tokens.map(token => token.text);
    const endOfItem = (item: string, from = 0) => {
        const wanted = words(item);
        const end = contiguous(passage, wanted, from);
        return wanted.length && end >= 0
            && sameClinicalText(item, quoted.slice(tokens[end - wanted.length].start, tokens[end - 1].end)) ? end : -1;
    };
    if (endOfItem(values.serviceName) < 0) return false;
    let from = 0;
    for (const item of dossierServiceItems(values.items)) {
        from = endOfItem(item, from);
        if (from < 0) return false;
    }
    return true;
}

function writtenFieldsMatch(kind: DossierFactKind, values: Readonly<Record<string, string>>, body: string, start: number, end: number): boolean {
    switch (kind) {
        case 'therapy': return therapyDosageWritten(values, body.slice(start, end)) && therapyStartWritten(values, body, start, end);
        case 'observation': return dossierObservationFieldsWritten(values, body, start, end);
        case 'service_prescription': return servicePrescriptionWritten(values, body.slice(start, end));
        default: return true;
    }
}

export function recheckPreparedWrittenFields(fact: DossierFact, text: string | null, units: readonly DossierUnit[]): DossierFact {
    const { values, evidence, kind, origin } = fact;
    if (origin !== 'prepared' || !RECHECKED_KINDS.has(kind)
        || (values.preparedCheck !== 'verified' && values.preparedCheck !== 'approximate')) return fact;
    const unit = units.find(candidate => candidate.index === evidence?.unit);
    if (text !== null && unit && evidence) {
        const body = unitText(text, unit);
        if (evidence.end <= body.length && writtenFieldsMatch(kind, values, body, evidence.start, evidence.end)) return fact;
    }
    return { ...fact, values: { ...values, preparedCheck: text === null ? 'no_text' : 'value_missing' } };
}

/** Prima posizione da `from` in cui `wanted` compare contiguo; restituisce l'indice dopo l'ultima parola, -1 se assente. */
function contiguous(passage: readonly string[], wanted: readonly string[], from = 0): number {
    if (!wanted.length) return from;
    for (let start = from; start + wanted.length <= passage.length; start += 1) {
        if (wanted.every((word, k) => passage[start + k] === word)) return start + wanted.length;
    }
    return -1;
}

function inOrder(passage: readonly string[], wanted: readonly string[]): number {
    const long = wanted.filter((word) => isNumber(word) || word.length >= 4);
    if (!long.length) return contiguous(passage, wanted);
    for (let start = 0; start < passage.length; start += 1) {
        if (passage[start] !== long[0]) continue;
        let at = start + 1; let k = 1;
        const limit = start + long.length * 3 + 2;
        while (k < long.length && at < passage.length && at < limit) { if (passage[at] === long[k]) k += 1; at += 1; }
        if (k === long.length) return at;
    }
    return -1;
}

/** Ogni parola lunga (non numerica) di `wanted` compare nel passo, in qualsiasi ordine: per nomi di ausili e prestazioni. */
function allNameWords(passage: readonly string[], wanted: readonly string[]): boolean {
    const long = wanted.filter((word) => !isNumber(word) && word.length >= 4);
    return long.length > 0 ? long.every((word) => passage.includes(word)) : wanted.every((word) => passage.includes(word));
}

/** I numeri `wanted` sono, nell'ordine, i primi numeri del passo dopo la posizione `from`. */
function firstNumbersAfter(passage: readonly string[], from: number, wanted: readonly string[]): number {
    let at = from;
    for (const number of wanted) {
        while (at < passage.length && !isNumber(passage[at])) at += 1;
        if (passage[at] !== number) return -1;
        at += 1;
    }
    return at;
}

export interface PreparedFieldCheck { check: 'ok' | 'value_missing' | 'status_conflict' | 'subject_conflict'; negated: boolean; notes: string[]; drop: string[] }

/**
 * Controllo posizionale dei campi sul passo del documento (parole del testo di MediFlow):
 * il soggetto del fatto (farmaco, esame, scala, diagnosi) e poi i suoi valori, nell'ordine
 * in cui il documento li scrive. Un valore preso da una riga vicina non passa.
 */
export function verifyPreparedFields(kind: DossierFactKind, values: Readonly<Record<string, string>>, passage: readonly string[]): PreparedFieldCheck {
    return verifyFields(kind, values, passage);
}

function verifyFields(kind: DossierFactKind, values: Readonly<Record<string, string>>, passage: readonly string[], source?: { body: string; start: number; end: number; context: ClinicalContext }): PreparedFieldCheck {
    const out: PreparedFieldCheck = { check: 'ok', negated: false, notes: [], drop: [] };
    const fail = (check: PreparedFieldCheck['check']) => ({ ...out, check });
    const foreign = Object.entries(values).some(([field, value]) => ['dosage', 'value', 'scaleTotal', 'scaleMax', 'percentage'].includes(field) && FOREIGN_DIGITS.test(value));
    if (foreign) return fail('value_missing');
    let subjectAt = -1;
    let drugEnd = 0;
    switch (kind) {
        case 'therapy': {
            const drug = words(values.drugName);
            const end = contiguous(passage, drug);
            if (!drug.length || end < 0) return fail('value_missing');
            subjectAt = end - drug.length;
            drugEnd = end;
            if (firstNumbersAfter(passage, end, words(values.dosage).filter(isNumber)) < 0) return fail('value_missing');
            const principle = words(values.activePrinciple);
            if (principle.length && contiguous(drug, principle) < 0) {
                const near = contiguous(passage.slice(Math.max(0, subjectAt - 6), end + 6), principle) >= 0;
                if (!near) { out.notes.push(`Principio attivo proposto, non scritto nel documento accanto al farmaco: ${values.activePrinciple}.`); out.drop.push('activePrinciple'); }
            }
            break;
        }
        case 'observation': {
            const display = words(values.display);
            const end = contiguous(passage, display);
            if (!display.length || end < 0) return fail('value_missing');
            const value = words(values.value);
            const valueEnd = value.some(isNumber) ? firstNumbersAfter(passage, end, value.filter(isNumber)) : contiguous(passage.slice(0, end + 4), value, end);
            if (valueEnd < 0 || (value.some(isNumber) && passage.slice(end, valueEnd).filter(isNumber).length !== value.filter(isNumber).length)) return fail('value_missing');
            const unit = words(values.unit);
            if (unit.length && contiguous(passage.slice(0, valueEnd + unit.length + 2), unit, valueEnd) < 0) return fail('value_missing');
            break;
        }
        case 'reported_scale': {
            const scale = inOrder(passage, words(values.scaleName));
            if (scale < 0) return fail('value_missing');
            const numbers = [...words(values.scaleTotal).filter(isNumber), ...words(values.scaleMax).filter(isNumber)];
            if (firstNumbersAfter(passage, scale, numbers) < 0) return fail('value_missing');
            break;
        }
        case 'diagnosis': {
            const code = words(values.code);
            const codeEnd = contiguous(passage, code);
            const description = inOrder(passage, words(values.description));
            if (codeEnd < 0 || description < 0) return fail('value_missing');
            break;
        }
        case 'exemption':
            if (contiguous(passage, words(values.code)) < 0) return fail('value_missing');
            break;
        case 'service_prescription':
            // Nomi di prestazioni e ausili: si controllano le parole; quantità e frequenze non sono valori verificati.
            if (!allNameWords(passage, words(values.serviceName))) return fail('value_missing');
            if (values.requestReference && contiguous(passage, words(values.requestReference)) < 0) return fail('value_missing');
            break;
        case 'prosthetic':
            if (!allNameWords(passage, words(values.description))) return fail('value_missing');
            if (values.isoCode && contiguous(passage, words(values.isoCode)) < 0) return fail('value_missing');
            break;
        default:
            break;
    }
    if (!structuredContextApplies(kind)) return out;
    const body = source?.body ?? passage.join(' ');
    const quoteStart = source?.start ?? 0;
    const quoteEnd = source?.end ?? body.length;
    const context = source?.context ?? clinicalFactContext(kind, values, body, quoteStart, quoteEnd);
    if (kind === 'therapy') {
        const tokens = clinicalTokens(body.slice(quoteStart, quoteEnd));
        const start = quoteStart + tokens[subjectAt].start;
        const end = quoteStart + tokens[drugEnd - 1].end;
        const { after } = clinicalSentence(body, start, end);
        if (firstNumbersAfter(words(after), 0, words(values.dosage).filter(isNumber)) < 0) return fail('value_missing');
        if (values.status === 'active' && context.suspended) return fail('status_conflict');
    }
    if ((kind === 'therapy' || kind === 'diagnosis') && values.subject !== 'familiare' && context.family) return fail('subject_conflict');
    out.negated = context.negated;
    return out;
}

function sentenceBefore(text: string, units: readonly DossierUnit[], evidence: DossierEvidence): string[] {
    const unit = units.find((candidate) => candidate.index === evidence.unit);
    if (!unit) return [];
    const head = unitText(text, unit).slice(0, evidence.start);
    const boundary = Math.max(head.lastIndexOf('\n'), ...[...head.matchAll(/[.;!?](?=\s)/gu)].map((match) => match.index!));
    return words(head.slice(boundary + 1));
}

/** Percentuale d'invalidità: scritta come «N%» o «N per cento» nel testo del passo. */
function percentageWritten(percentage: string, excerpt: string): boolean {
    const number = words(percentage).find(isNumber);
    if (!number) return false;
    return new RegExp(`(?:^|[^0-9.,])${number.replace(/[.,]/gu, '[.,]')}\\s*(?:%|per\\s*cento)`, 'iu').test(excerpt);
}
// ---------------------------------------------------------------------------
// Fatti dall'estrazione preparata
// ---------------------------------------------------------------------------

export interface PreparedFactsInput {
    source: PreparedSource;
    icd11Checks?: Readonly<Record<string, { title: string } | 'not_found' | 'unavailable'>>;
    /** Testo estratto da MediFlow; null se l'estrazione non è riuscita. */
    text: string | null;
    units: readonly DossierUnit[];
    /** Data letta da MediFlow nel testo o nel nome: prevale su quella dell'estrazione. */
    documentDate: string | null;
    /** Proposte dei parser locali per la stessa fonte: restano tutte. */
    parserFacts: readonly DossierFact[];
    now: Date;
}

export interface PreparedFactsResult { facts: DossierFact[]; notes: string[]; documentDate: string | null }

function daysBetween(fromIso: string, to: Date): number {
    return Math.floor((to.getTime() - new Date(`${fromIso}T00:00:00Z`).getTime()) / 86_400_000);
}

/** Una data dell'estrazione vale solo se valida e non futura. */
function notFuture(value: string | null | undefined, now: Date): string | null {
    return value && validIso(value) && daysBetween(value, now) >= 0 ? value : null;
}

/** Data del documento: quella letta da MediFlow, altrimenti quella dell'estrazione se non futura. */
export function preparedDocumentDate(source: PreparedSource, appDate: string | null, now: Date): string | null {
    return appDate ?? notFuture(source.documentDate, now);
}

/** Identità stabile del fatto: fonte, tipo, valori e citazione così come proposti, non i valori derivati. */
function stableFactId(sha: string, item: PreparedFactInput): string {
    const raw: Record<string, string> = { ...item.values, quote: item.quote ?? '', source: sha };
    return `p-${dossierFactId(item.kind, 0, 0, raw)}`;
}

/**
 * Converte le proposte preparate in fatti del dossier. Le proposte dei parser restano
 * tutte: l'accettazione in blocco rifiuta solo quelle che un fatto preparato accettato
 * sostituisce. Le proposte preparate uguali a una proposta codificata del parser non si ripetono.
 */
export function preparedDossierFacts(input: PreparedFactsInput): PreparedFactsResult {
    const { source, text, units, now } = input;
    const documentDate = preparedDocumentDate(source, input.documentDate, now);
    const date = documentDate ?? '';
    const notes: string[] = [];
    if (!input.documentDate && source.documentDate && !documentDate) notes.push('La data del documento proposta dall’estrazione è futura o non valida: ignorata.');
    const codedParser = input.parserFacts.filter((fact) => fact.origin === 'parser:icd' || fact.origin === 'parser:exemption'
        || (fact.origin === 'parser:lab' && Boolean(fact.values.code)));
    const facts: DossierFact[] = [];
    const ids = new Set<string>();
    const representedParserFacts = new Set<string>();
    const uncoded = new Set<string>();
    for (const item of source.facts) {
        const factId = stableFactId(source.sha256, item);
        if (ids.has(factId)) continue;
        ids.add(factId);
        const values: Record<string, string> = { ...item.values };
        if (structuredContextApplies(item.kind)) {
            delete values.contextReview;
            delete values.documentedSuspension;
        }
        const factNotes: string[] = [];
        for (const field of Object.keys(values)) if (DATE_FIELDS.has(field) && !notFuture(values[field], now)) delete values[field];
        switch (item.kind) {
            case 'therapy': {
                values.startDate ??= '';
                // Un farmaco citato senza dose resta un farmaco: la posologia lo dichiara, non la inventa.
                values.dosage ||= DOSAGE_NOT_STATED;
                if (!['active', 'suspended', 'completed'].includes(values.status ?? '')) values.status = 'completed';
                if (values.status === 'active' && (!date || daysBetween(date, now) > PREPARED_ACTIVE_THERAPY_MAX_AGE_DAYS)) {
                    values.status = 'completed';
                    values.temporality = [values.temporality, `indicata in corso dal documento, non recente`].filter(Boolean).join('; ');
                }
                break;
            }
            case 'observation': {
                values.observedAt ||= date;
                // Codice e unità solo dal catalogo locale, qualunque cosa proponga il file.
                delete values.code; delete values.unitCode;
                const quantity = parseClinicalQuantity(values.value);
                const catalogValue = quantity && quantity.qualifier !== '='
                    ? values.value.replace(/^(?:[<>]=?|[≤≥])\s*/u, '') : values.value ?? '';
                const coded = catalogObservationCode(values.display ?? '', values.unit ?? '', catalogValue);
                if (!coded) {
                    uncoded.add(values.display?.trim() || 'Esame senza nome');
                    continue;
                }
                values.code = coded.code; values.unitCode = coded.unitCode; values.codeSource = 'catalogo locale: nome e unità coincidenti';
                break;
            }
            case 'diagnosis': {
                values.date ||= date;
                if (values.code && !values.system) values.system = 'ICD-10';
                break;
            }
            case 'service_prescription': values.prescribedAt ||= date; break;
            case 'prosthetic': values.prescribedAt ||= date; values.status ||= 'prescribed'; break;
            case 'exemption': values.code = (values.code ?? '').toUpperCase(); break;
            default: values.date ||= date; break;
        }
        let evidence: DossierEvidence | null = null;
        let check: PreparedCheck;
        let negated = false;
        if (text === null || !units.length) check = 'no_text';
        else if (NARRATIVE.has(item.kind)) {
            // Un testo descrittivo è verificato solo se è esso stesso un passo del documento; il titolo è quello del tipo.
            values.title = NARRATIVE_TITLES[item.kind] ?? values.title ?? '';
            const textAnchor = values.text ? anchorPreparedQuote(text, units, values.text) : null;
            const passage = textAnchor && textAnchor.words.length === preparedTokens(values.text).length ? textAnchor : null;
            const quoted = item.quote ? anchorPreparedQuote(text, units, item.quote) : null;
            evidence = passage?.evidence ?? quoted?.evidence ?? null;
            check = passage ? (passage.match === 'exact' ? 'verified' : 'approximate') : 'paraphrase';
            if (passage && item.kind === 'invalidity' && values.percentage && !percentageWritten(values.percentage, passage.evidence.excerpt)) check = 'value_missing';
            if (passage && item.kind === 'anamnesis' && values.subject !== 'familiare'
                && passage.words.some((word) => legacyPreparedFamily.test(word))) check = 'subject_conflict';
        } else if (!item.quote) check = 'no_quote';
        else if (!quoteLongEnough(item.quote)) check = 'short_quote';
        else {
            const anchor = anchorPreparedQuote(text, units, item.quote);
            if (!anchor) check = 'not_found';
            else {
                evidence = anchor.evidence;
                // I valori si confrontano con le parole del documento senza tolleranza, anche in lettura approssimata.
                const { start, end, unit: unitIndex } = anchor.evidence;
                const unit = units.find((candidate) => candidate.index === unitIndex)!;
                const body = unitText(text, unit);
                if (item.kind === 'therapy' && !therapyStartWritten(values, body, start, end)) values.startDate = '';
                const structured = structuredContextApplies(item.kind);
                const context = structured ? clinicalFactContext(item.kind, values, body, start, end) : undefined;
                const fields = verifyFields(item.kind, values, anchor.words, context && { body, start, end, context });
                negated = context?.negated ?? sentenceBefore(text, units, evidence).some((word) => legacyPreparedNegation.has(word));
                if (context) {
                    const declaredSuspension = item.kind === 'therapy' && isHistoricalTherapy(item.values.status);
                    if (context.suspended && declaredSuspension) values.documentedSuspension = 'true';
                    const review = contextReview(context, declaredSuspension);
                    if (review) values.contextReview = review;
                }
                for (const field of fields.drop) delete values[field];
                factNotes.push(...fields.notes);
                check = fields.check === 'ok' ? (anchor.match === 'exact' ? 'verified' : 'approximate') : fields.check;
                if (fields.check === 'ok' && !writtenFieldsMatch(item.kind, values, body, start, end)) check = 'value_missing';
            }
        }
        if (item.kind === 'therapy' && values.activePrinciple && check !== 'verified' && check !== 'approximate') {
            factNotes.push(`Principio attivo proposto: ${values.activePrinciple}.`);
            delete values.activePrinciple;
        }
        if (item.kind === 'diagnosis' && (item.hasDiagnosisCodeProposal || values.proposedCode)) {
            const verified = check === 'verified' || check === 'approximate';
            const writtenCodes: readonly string[] = evidence?.excerpt.toUpperCase().match(/[\p{L}\p{N}]+(?:[./&-][\p{L}\p{N}]+)*/gu) ?? [];
            if (!verified || !values.code || !writtenCodes.includes(values.code.toUpperCase()) || !['ICD-9', 'ICD-10', 'ICD-11'].includes(values.system)) {
                if (verified && values.code) check = 'value_missing';
                delete values.code;
                delete values.system;
            }
            if (values.proposedCode) {
                const lookup = input.icd11Checks?.[values.proposedCode];
                if (lookup && typeof lookup === 'object') values.proposedTitle = lookup.title;
                else if (lookup === 'unavailable') {
                    factNotes.push('Catalogo WHO non disponibile. Il codice ICD-11 sarà verificato all’applicazione.');
                } else {
                    delete values.proposedCode;
                    if (lookup === 'not_found') factNotes.push('Codice proposto assente dal catalogo WHO.');
                }
            }
            if (values.proposedCode && values.code) {
                values.documentCode = values.code;
                values.documentSystem = values.system;
                for (const fact of codedParser) {
                    const other = fact.evidence;
                    if (fact.kind === 'diagnosis' && sameIdentity(fact, values) && fact.values.system === values.system && evidence && other
                        && evidence.unit === other.unit && evidence.start < other.end && other.start < evidence.end) representedParserFacts.add(fact.factId);
                }
                delete values.code;
                delete values.system;
            }
        }
        values.preparedCheck = check;
        if (factNotes.length) values.preparedNotes = factNotes.join(' ');
        if (!(RECHECKED_KINDS.has(item.kind) && check === 'value_missing')
            && codedParser.some((fact) => fact.kind === item.kind && sameIdentity(fact, values))) continue;
        facts.push({ factId, kind: item.kind, origin: 'prepared', evidence, negated, values, decision: 'pending' });
    }
    if (uncoded.size) notes.push(`Esami senza codice LOINC: ${[...uncoded].join(', ')}.`);
    if (source.summary) {
        const values: Record<string, string> = { title: source.summary.title, date: notFuture(source.summary.date, now) ?? date, text: source.summary.text,
            textSource: 'prepared', preparedCheck: 'summary', preparedCoverage: source.coverage.complete ? 'complete' : 'partial',
            ...(source.coverage.pages ? { preparedPages: String(source.coverage.pages) } : {}),
            ...(notes.length ? { preparedNotes: notes.join(' ') } : {}) };
        facts.push({ factId: `p-${dossierFactId('document_entry', 0, 0, { title: values.title, text: values.text, source: source.sha256 })}`, kind: 'document_entry',
            origin: 'prepared', evidence: null, negated: false, values, decision: 'pending' });
    } else {
        notes.push('L’estrazione preparata non contiene una sintesi: resta la voce di diario col testo completo.');
    }
    return { facts: [...input.parserFacts.filter(fact => !representedParserFacts.has(fact.factId)), ...facts], notes, documentDate };
}

const SUBJECT_FIELD: Partial<Record<DossierFactKind, string>> = {
    therapy: 'drugName', diagnosis: 'description', observation: 'display', service_prescription: 'serviceName', prosthetic: 'description', reported_scale: 'scaleName',
};

/** Stesso soggetto clinico: le parole lunghe di uno contengono quelle dell'altro. */
function sameSubject(left: DossierFact, right: DossierFact): boolean {
    const field = SUBJECT_FIELD[left.kind];
    if (!field) return false;
    const a = words(left.values[field]).filter((word) => word.length >= 4); const b = words(right.values[field]).filter((word) => word.length >= 4);
    if (!a.length || !b.length) return false;
    return a.every((word) => b.includes(word)) || b.every((word) => a.includes(word));
}

function sameIdentity(fact: DossierFact, values: Record<string, string>): boolean {
    const v = fact.values;
    const words = (value: string | undefined) => preparedTokens(value ?? '').map((token) => token.text).join(' ');
    switch (fact.kind) {
        case 'diagnosis': return Boolean(v.code && values.code) && v.code.toUpperCase() === values.code.toUpperCase();
        case 'exemption': return v.code?.toUpperCase() === values.code?.toUpperCase();
        case 'observation': return v.code === values.code && v.observedAt === values.observedAt
            && words(v.value) === words(values.value) && sameClinicalValue(v.value, values.value);
        default: return false;
    }
}

// ---------------------------------------------------------------------------
// Accettazione in blocco: solo il verificato, nuovo e senza blocchi
// ---------------------------------------------------------------------------

export interface PreparedBulkInput {
    record: DossierRecord;
    documentKey: string;
    assessment: (ref: string) => DossierFactAssessment | undefined;
    exemptionCodes: ReadonlySet<string>;
    /** Riferimenti di fatti che la stessa operazione accetta in altri documenti. */
    acceptedElsewhere: ReadonlySet<string>;
    /** Riferimenti di fatti che la stessa operazione mette da parte in altri documenti. */
    setAsideElsewhere: ReadonlySet<string>;
    /** Riferimenti di fatti in conflitto o confrontati con un conflitto, in qualunque documento. */
    conflicted: ReadonlySet<string>;
    /** Nome della fonte per chiave di documento, per il motivo dei doppioni. */
    documentNames: Readonly<Record<string, string>>;
    /** Il medico ha letto le sintesi e chiede di accettarle; la stessa dichiarazione conferma il residuo. */
    includeSummaries: boolean;
}

export interface PreparedBulkResult {
    facts: DossierFact[];
    acknowledgeResidual: boolean;
    accepted: string[];
    setAside: string[];
    counts: { accepted: number; alreadyPresent: number; superseded: number; setAside: number; leftPending: number };
}

const PARSER_ELIGIBLE = new Set<DossierFact['origin']>(['parser:lab', 'parser:icd', 'parser:exemption']);
const PARSER_ELIGIBLE_KINDS = new Set<DossierFactKind>(['diagnosis', 'exemption', 'observation']);
const SUPERSEDABLE = new Set<DossierFact['origin']>(['parser:section', 'parser:scale']);
const AUTOMATIC_READING = new Set<DossierFact['origin']>(['parser:lab', 'parser:icd', 'parser:exemption', 'parser:section', 'parser:scale']);

export const BULK_NOTE = {
    automaticReading: 'Lettura automatica non verificata.',
    supersededByPrepared: 'Sostituita dall’estrazione preparata verificata dello stesso tipo.',
    supersededBySummary: 'Sostituita dalla sintesi accettata; il testo completo resta nell’allegato.',
} as const;

export function isPreparedSummary(fact: DossierFact): boolean {
    return fact.origin === 'prepared' && fact.values.preparedCheck === 'summary';
}

/** Una proposta entra nel blocco solo se verificabile sulla fonte (la sintesi solo su richiesta esplicita). */
export function preparedFactEligible(fact: DossierFact, exemptionCodes: ReadonlySet<string>, includeSummaries = false): boolean {
    if (fact.values.proposedCode || fact.negated || dossierFactBlockers(fact, { exemptionCodes }).length) return false;
    if (fact.origin === 'prepared') {
        if (isPreparedSummary(fact)) return includeSummaries;
        return Boolean(fact.evidence) && (fact.values.preparedCheck === 'verified' || fact.values.preparedCheck === 'approximate');
    }
    return PARSER_ELIGIBLE.has(fact.origin) && PARSER_ELIGIBLE_KINDS.has(fact.kind) && Boolean(fact.evidence);
}

/** Unità di testo di MediFlow, se contate per pagina: servono a confrontare la copertura dichiarata. */
function appPageCount(record: DossierRecord): number | null {
    return record.extraction.state === 'extracted' && record.extraction.unitBasis === 'pages' ? record.extraction.units.length : null;
}

/**
 * La regola di «Accetta il verificato» (WUL-927), solo per i documenti con estrazione preparata.
 * Accetta i fatti preparati con citazione ritrovata, le proposte codificate trovate nel testo e la voce
 * di diario col documento intero; mette da parte doppioni e altre letture automatiche, con il motivo;
 * lascia al medico sintesi, conflitti, negazioni e tutto ciò che non rientra con certezza in una classe.
 * Il residuo si conferma solo con la dichiarazione del medico sulle sintesi.
 */
export function preparedBulkDecisions(input: PreparedBulkInput): PreparedBulkResult {
    const { record, documentKey } = input;
    const counts = { accepted: 0, alreadyPresent: 0, superseded: 0, setAside: 0, leftPending: 0 };
    const accepted: string[] = [];
    const setAside: string[] = [];
    if (!record.facts.some((fact) => fact.origin === 'prepared')) {
        return { facts: record.facts, acknowledgeResidual: false, accepted, setAside, counts: { ...counts, leftPending: record.facts.filter((fact) => fact.decision === 'pending').length } };
    }
    const refOf = (fact: DossierFact) => `${documentKey}#${fact.factId}`;
    const acceptedNow = new Set(input.acceptedElsewhere);
    const setAsideNow = new Set(input.setAsideElsewhere);
    const supersedableHere = new Set(record.facts.filter((fact) => SUPERSEDABLE.has(fact.origin) && fact.decision === 'pending').map(refOf));
    const heldForPhysician = (fact: DossierFact) => fact.negated || input.conflicted.has(refOf(fact)) || input.assessment(refOf(fact))?.status === 'conflict';
    const decide = (fact: DossierFact, decision: DossierFact['decision'], note?: string): DossierFact =>
        ({ ...fact, decision, decidedBy: 'accept_verified', ...(note ? { note } : {}) });
    const accept = (fact: DossierFact) => { counts.accepted += 1; accepted.push(refOf(fact)); acceptedNow.add(refOf(fact)); return decide(fact, 'accepted'); };
    const reject = (fact: DossierFact, note: string) => { setAside.push(refOf(fact)); setAsideNow.add(refOf(fact)); return decide(fact, 'rejected', note); };
    const putAside = (fact: DossierFact, note: string) => { counts.setAside += 1; return reject(fact, note); };
    const supersede = (fact: DossierFact, note: string) => { counts.superseded += 1; return reject(fact, note); };
    const sourceOf = (ref: string) => {
        const key = ref.slice(0, ref.indexOf('#'));
        return key === documentKey ? null : input.documentNames[key] ?? '';
    };
    const duplicateNote = (ref: string, acceptedTwin: boolean) => {
        const source = sourceOf(ref);
        const voice = acceptedTwin ? 'una voce accettata' : 'una voce';
        return source === null ? `Doppione di ${voice} di questo documento.` : source ? `Doppione di ${voice} di «${source}».` : `Doppione di ${voice} di un altro documento.`;
    };
    const first = record.facts.map((fact) => {
        if (fact.decision !== 'pending' || fact.values.proposedCode || fact.origin === 'parser:document' || fact.origin === 'manual' || heldForPhysician(fact)) return fact;
        if (fact.origin === 'prepared' && RECHECKED_KINDS.has(fact.kind) && ['value_missing', 'no_text'].includes(fact.values.preparedCheck)) return fact;
        const assessment = input.assessment(refOf(fact));
        if (assessment?.status === 'already_present') { counts.alreadyPresent += 1; return decide(fact, 'already_present'); }
        if (assessment?.status === 'duplicate_in_dossier') {
            const twins = assessment.relatedFactRefs.filter((related) => !setAsideNow.has(related) && !(fact.origin === 'prepared' && supersedableHere.has(related)));
            if (twins.length && twins.every((related) => acceptedNow.has(related))) {
                counts.alreadyPresent += 1;
                return decide(fact, 'already_present', duplicateNote(twins[0], true));
            }
            if (twins.length) return putAside(fact, duplicateNote(twins[0], false));
        }
        if (SUPERSEDABLE.has(fact.origin)) return fact;
        return preparedFactEligible(fact, input.exemptionCodes, input.includeSummaries) ? accept(fact) : fact;
    });
    const written = (fact: DossierFact) => { const outcome = latestAppliedOutcome(record, fact.factId)?.outcome; return outcome === 'applied' || outcome === 'already_present'; };
    const summaryAccepted = first.some((fact) => isPreparedSummary(fact) && fact.decision === 'accepted');
    const summaryWritten = first.some((fact) => isPreparedSummary(fact) && fact.decision === 'accepted' && written(fact));
    const keptPrepared = first.filter((fact) => fact.origin === 'prepared' && (fact.decision === 'accepted' || fact.decision === 'already_present') && !isPreparedSummary(fact));
    const facts = first.map((fact) => {
        if (fact.decision !== 'pending') return fact;
        if (fact.origin === 'parser:document') {
            if (summaryWritten) return supersede(fact, BULK_NOTE.supersededBySummary);
            if (!summaryAccepted && !dossierFactBlockers(fact, { exemptionCodes: input.exemptionCodes }).length) {
                if (input.assessment(refOf(fact))?.status === 'already_present') { counts.alreadyPresent += 1; return decide(fact, 'already_present'); }
                return accept(fact);
            }
        } else if (SUPERSEDABLE.has(fact.origin) && keptPrepared.some((other) => other.kind === fact.kind && sameSubject(other, fact))) {
            return supersede(fact, BULK_NOTE.supersededByPrepared);
        } else if (!heldForPhysician(fact) && AUTOMATIC_READING.has(fact.origin)) {
            return putAside(fact, BULK_NOTE.automaticReading);
        }
        counts.leftPending += 1;
        return fact;
    });
    const summary = facts.find(isPreparedSummary);
    const pages = appPageCount(record);
    const acknowledgeResidual = Boolean(input.includeSummaries && summary && summary.decision === 'accepted' && written(summary) && summary.values.preparedCoverage === 'complete'
        && (pages === null || summary.values.preparedPages === String(pages)));
    return { facts, acknowledgeResidual, accepted, setAside, counts };
}
