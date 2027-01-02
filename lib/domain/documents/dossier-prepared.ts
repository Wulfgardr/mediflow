import { parseClinicalDate } from '../../clinical-date';
import { patientDisplayName } from '../../patient-identity';
import { clinicalFactContext, clinicalSentence, clinicalSentencesAround, clinicalTokens, contextReview, isHistoricalTherapy, legacyPreparedFamily, legacyPreparedNegation, negationCues, structuredContextApplies, type ClinicalContext } from './clinical-context-lexicon';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';
import { inferServicePrescriptionCategory } from '../../prescription-domain';
import { catalogObservationCode, prostheticStatusOf, SOURCE_DOUBT } from './dossier-sections';
import { writtenIsoDates } from './dossier-explicit-date';
import { documentBirth } from './dossier-identity';
import { anchorTabularQuote } from './dossier-tabular-quote';
import { identityName, normalizeDosage, sameClinicalText, parseClinicalQuantity, sameClinicalValue, sameDosage } from './dossier-clinical-equality';
import { isWhoCheckCode } from '../../reference-data/icd11-who-code-check-contract';
import {
    DOSSIER_FACT_TARGET, decideByPhysician, diagnosisName, dossierFactBlockers, dossierFactId, dossierServiceItems, doubtfulDiagnosis, extractDossierCandidates, isWrittenOutcome, latestAppliedOutcome, unitText,
    type DossierEvidence, type DossierFact, type DossierFactAssessment, type DossierFactKind, type DossierRecord, type DossierUnit,
} from './dossier-import';
import { AGENT_DOSAGE_NOT_STATED as DOSAGE_NOT_STATED, THERAPY_NOT_RECENT } from '../../agent-visit-review-labels';
import { isRecord } from '../../is-record';
import { classifyObservationRange, hasTwoReadings, REPORTED_FLAG_SOURCE, reportedFlag } from '../../observation-range';
import { dictatedTherapy } from './therapy-evidence';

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
const NARRATIVE = new Set<DossierFactKind>(['anamnesis', 'assessment', 'imaging_report', 'care_context', 'document_entry', 'invalidity']);
const QUALIFIERS_WRITTEN = new Set<DossierFactKind>([...NARRATIVE, 'reported_scale']);
const UNDOUBTED_CERTAINTY = new Set(['', 'certa', 'certo', 'confermata', 'confermato']);
export const declaresDoubt = (certainty = '') => !UNDOUBTED_CERTAINTY.has(certainty.trim().toLowerCase());
const PROPOSED_TEXT_LABELS = { temporality: 'Riferimento temporale', clinicalQuestion: 'Quesito', text: 'Testo' } as const;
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
const str = (value: unknown, max = 20000): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const validIso = (value: string) => value.length === 10 && parseClinicalDate(value) !== null;

function preparedDate(raw: unknown) {
    const value = str(raw, 10);
    return validIso(value) ? value : undefined;
}

const positivePage = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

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
            birthDate: preparedDate(patientRaw.birthDate),
        } : null;
        const documentDate = preparedDate(raw.documentDate) ?? null;
        const summaryRaw = isRecord(raw.summary) ? raw.summary : null;
        const summaryText = str(summaryRaw?.text);
        const summary = summaryText ? { title: str(summaryRaw?.title, 200) || 'Sintesi del documento', text: summaryText,
            date: preparedDate(summaryRaw?.date) ?? documentDate ?? '' } : null;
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
            if (kind === 'diagnosis') {
                values.description = diagnosisName(values.description);
                if (!values.description) { warnings.push(`Fonte ${index + 1}, fatto ${factIndex + 1}: manca il nome della diagnosi.`); return; }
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
        const pages = positivePage(coverageRaw.pages) ? coverageRaw.pages : null;
        const unreadablePages = Array.isArray(coverageRaw.unreadablePages)
            ? coverageRaw.unreadablePages.filter(positivePage) : [];
        sources.push({
            sha256, fileName: str(raw.fileName, 400), patient, documentDate, documentType: str(raw.documentType, 80), summary, facts,
            coverage: { pages, unreadablePages, complete: coverageRaw.complete === true && unreadablePages.length === 0, note: str(coverageRaw.note, 2000) },
        });
    });
    return { ok: true, value: { schema: DOSSIER_PREPARED_SCHEMA, preparedAt: str(parsed.preparedAt, 40), preparedBy: str(parsed.preparedBy, 120), sources }, warnings };
}
export function preparedPatientGroup(patient: PreparedPatient | null, text: string | null) {
    if (!patient || !text) return null;
    const { taxCode = '', lastName = '', firstName = '' } = patient;
    if (isValidItalianTaxCodeChecksum(taxCode) && new RegExp(`(?:^|[^A-Z0-9])${taxCode}(?:[^A-Z0-9]|$)`, 'u').test(text.toUpperCase()))
        return { key: `cf:${taxCode}` };
    const written = words(text);
    const name = [lastName, firstName].map(part => part.toLocaleLowerCase('it-IT').replace(/\s+/gu, ' ').trim());
    if (!name.map(words).every(part => part.length && contiguous(written, part) >= 0)) return null;
    const birth = documentBirth(text)?.value ?? '';
    const key = patient.birthDate && !birth ? null : `nome:${name[0]}|${name[1]}|${birth}`;
    return { key, label: [patientDisplayName(patient), birth].filter(Boolean).join(' · ') };
}

export function preparedPatientKey(patient: PreparedPatient | null, text: string | null): string | null {
    return preparedPatientGroup(patient, text)?.key ?? null;
}

export function preparedPatientLabel(patient: PreparedPatient | null): string {
    return patient ? [patientDisplayName(patient), patient.taxCode, patient.birthDate].filter(Boolean).join(' · ') : '';
}

type Token = ReturnType<typeof clinicalTokens>[number];

export function preparedTokens(text: string): Token[] { return clinicalTokens(text); }

function withinOneEdit(a: string, b: string): boolean {
    if (Math.min(a.length, b.length) < 5 || /[0-9]/u.test(a + b) || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i += 1;
    return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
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
    const wanted = words(quote);
    const allowed = Math.max(1, Math.floor(wanted.length / 6));
    let best: { unit: DossierUnit; from: number; tokens: Token[]; differences: number } | null = null;
    for (const unit of units) {
        const tokens = preparedTokens(unitText(text, unit));
        for (let start = 0; start + wanted.length <= tokens.length; start += 1) {
            const differences = quoteDifferences(tokens, start, wanted);
            if (differences > allowed) continue;
            if (!best || differences < best.differences) best = { unit, from: start, tokens, differences };
            if (differences === 0) break;
        }
        if (best?.differences === 0) break;
    }
    if (best?.differences !== 0) {
        const tabular = anchorTabularQuote(text, units, quote);
        if (tabular) return { match: tabular.match, words: tabular.words, evidence: tabular.evidence };
    }
    if (!best) return null;
    const body = unitText(text, best.unit);
    const first = best.tokens[best.from]; const last = best.tokens[best.from + wanted.length - 1];
    return { match: best.differences ? 'approximate' : 'exact', words: best.tokens.slice(best.from, best.from + wanted.length).map((token) => token.text),
        evidence: { unit: best.unit.index, start: first.start, end: last.end, excerpt: body.slice(first.start, last.end).replace(/\s+/gu, ' ').trim() } };
}

const words = (value: string | undefined) => preparedTokens(value ?? '').map((token) => token.text);
const isNumber = (word: string) => /^[0-9]/u.test(word);
const FOREIGN_DIGITS = /[^\P{N}0-9]/u;
const NOT_RECENT = new RegExp(`;? ?${THERAPY_NOT_RECENT}$`, 'u');
const VERIFIED_CHECKS = new Set<string | undefined>(['verified', 'approximate']);
const AID_CATEGORY = new Map(Object.entries({ oxygen: /ossigen/iu, repair: /riparaz/iu, replacement: /sostituz/iu, trial: /\bprova\b/iu }));
const AID_SEPARATOR = /[;\n]|\s+e\s+|(?:(?<!\d),|,(?!\d))(?![ \t]*\d+(?:[ \t]*(?:pz|pezz[oi]|confezion[ie]))?(?:\/\w+)?[ \t]*(?:[,;\n]|e\s+|$))/iu;
const AID_COUNT = /^(\d+(?: (?:pz|pezz[oi]|confezion[ie]))?)(?: di)? (.+?)(?= (?:die|giorno|mese)\b|$)/u;
const invalidityNegations = (text: string) => Array.from(negationCues(text), cue => cue.text.toLowerCase()).join(' ');
const DENIED = /indennit[àa] di accompagnamento\s*:?\s*(?:negata|non riconosciuta)|(?:negata|non (?:è )?riconosciuta) (?:l['’])?indennit[àa] di accompagnamento/iu;
const ALLOWANCE = new Map([
    ['riconosciuta', /indennit[àa] di accompagnamento\s*:?\s*(?:riconosciuta|concessa)|(?:^|[.,;:]\s*)riconosciuta (?:l['’])?indennit[àa] di accompagnamento/iu],
    ['negata o non riconosciuta', DENIED], ['non riconosciuta', DENIED], ['negata', DENIED],
]);
const VALUE_PREFIX = /^[ \t|:*]*(?:(?:pari a|di)[ \t]+)?((?:[<>]=?|[≤≥=])?[ \t]*[+−-]?[ \t]*)$/iu;
const BOUND = String.raw`-?\d+(?:[.,]\d+)?`;
const REFERENCE_RANGE = new RegExp(
    String.raw`^[ \t|]*(?:(?:con\s+)?(?:intervallo|range|valori?)\s+di\s+riferimento\s*[:=]?\s*)?\(?(?<range>(?<low>${BOUND})\s*[-–−]\s*(?<high>${BOUND})|(?<operator>[<>]=?|[≤≥])\s*(?<bound>${BOUND}))(?![\d.,]\d|[\p{L}\p{N}])`, 'iu',
);
const FLAG_AFTER_RANGE = new RegExp(String.raw`^[^\p{L}\p{N}↑↓]*(${REPORTED_FLAG_SOURCE})(?![\p{L}\p{N}'’-])`, 'iu');
const RANGE_LABEL = /^[ \t|]*(?:con\s+)?(?:intervallo|range|valori?)\s+di\s+riferimento\b/iu;
const PRIORITY = /\bpriorit[àa]\s*[:.=]?\s*\(?([UBDP])\)?(?![\p{L}\p{N}])/giu;
const ALTERNATIVE_PRIORITY = /^\s*(?:[/|,]|\b(?:o|oppure|e)\b)\s*\(?[UBDP]\b/iu;
const ORDER_BREAK = /\n(?![ \t]*quesito\b)|[ \t](?=prescrizione\s+\d+[:.)]|\d{1,2}\)\s)|,(?=\s*(?:(?:non )?si |prestazione ))|(?:;|(?<!priorit[àa]|nre)\.(?!\d))(?!\s*(?:(?:altra |classe di )?priorit[àa]|quesito\b|riferimento\b|nre\b))/iu;
const ORDER_EXCLUSION = new Set([...legacyPreparedNegation, 'o', 'oppure']);

function therapyDosageWritten(values: Readonly<Record<string, string>>, quoted: string): boolean {
    const tokens = preparedTokens(quoted);
    const afterDrug = contiguous(tokens.map(token => token.text), words(values.drugName));
    if (afterDrug <= 0) return false;
    const dose = words(values.dosage);
    const hasNumberBefore = (end: number) => tokens.slice(afterDrug, end).some(token => token.numeric);
    if (values.dosage === DOSAGE_NOT_STATED) return !hasNumberBefore(tokens.length);
    const from = contiguous(tokens.map(token => token.text), dose, afterDrug) - dose.length;
    const first = tokens[from];
    const last = tokens[from + dose.length - 1];
    if (!dose.length || !first || !last || from < afterDrug) return false;
    const before = quoted.slice(tokens[afterDrug - 1].end, first.start);
    const after = quoted.slice(last.end).trimStart();
    return !/[,;\n]|[.!?](?=\s)|[+−<>≤≥±-]\s*$/u.test(before)
        && !hasNumberBefore(from)
        && sameDosage(values.dosage, quoted.slice(first.start, last.end))
        && (!last.numeric || !/^[\p{L}\p{N}/%+−±-]/u.test(after));
}

const sameWrittenNumber = (value: string | undefined, source: string | undefined) =>
    sameClinicalValue(value, source) && hasTwoReadings(value) === hasTwoReadings(source);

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
    if (!sameWrittenNumber(values.value, sourceValue)) return false;
    const tail = body.slice(start + quantity.end).split('\n', 1)[0];
    const printed = tail.replace(/^[ \t]*(?:\*{1,2}(?=\s))?[ \t|]*/u, '');
    const unit = values.unit?.trim();
    if (unit && (!printed.startsWith(unit) || /^[\p{L}\p{N}/^*%]/u.test(printed.slice(unit.length)))) return false;
    const afterUnit = printed.slice(unit?.length);
    const range = REFERENCE_RANGE.exec(afterUnit);
    if (!range?.groups) return !RANGE_LABEL.test(afterUnit) && ![values.refLow, values.refHigh, values.refText].some(Boolean);
    const { low, high, operator = '', bound, range: written } = range.groups;
    const sourceLow = low ?? (/^[>≥]/u.test(operator) ? bound : undefined);
    const sourceHigh = high ?? (/^[<≤]/u.test(operator) ? bound : undefined);
    const flag = reportedFlag(`${written} ${FLAG_AFTER_RANGE.exec(afterUnit.slice(range[0].length))?.[1]}`);
    const rangeEnd = start + quantity.end + tail.length - afterUnit.length + range[0].length;
    return rangeEnd <= end
        && sameWrittenNumber(values.refLow, sourceLow) && sameWrittenNumber(values.refHigh, sourceHigh)
        && (!flag || flag === classifyObservationRange({ value: values.value, refLow: sourceLow, refHigh: sourceHigh, refText: written }))
        && (!values.refText || sameClinicalText(values.refText, written));
}

const SERVICE_SEPARATOR = /\s+(?:ed?|o|con)\s+|[+,/;]/iu;

export function dossierServiceItemCategory(name: string) {
    const [category = 'other', second] = new Set(name.split(SERVICE_SEPARATOR).map(inferServicePrescriptionCategory).filter(value => value !== 'other'));
    return second ? 'other' : category;
}

function servicePassage(body: string, start: number, end: number, service = '') {
    const tail = body.slice(end);
    const adjacent = /^[. ;\t]*(?:\r?\n)?[ \t]*quesito(?: diagnostico| clinico)?\s*[:=-][^\n;]*/iu.exec(tail) ?? ALTERNATIVE_PRIORITY.exec(tail);
    const wanted = words(service);
    const rows = (body.slice(start, end) + (adjacent?.[0] ?? '')).split(ORDER_BREAK)
        .filter(line => contiguous(words(line.split(/\bquesito\b/iu, 1)[0]), wanted) > 0);
    if (rows.length === 1) return rows[0] ?? '';
    const tails = rows.map(line => {
        const tokens = preparedTokens(line);
        const last = tokens[contiguous(tokens.map(token => token.text), wanted) - 1];
        return last ? { line, rest: line.slice(last.end) } : null;
    });
    if (tails.includes(null)) return '';
    const [row = '', duplicate] = tails.flatMap(tail =>
        tail && /^\s*(?:$|[.,;|:]|-\s|(?:il\s+\d+|in data|quesito|priorit[àa]|riferimento|nre)\b)/iu.test(tail.rest) ? [tail.line] : []);
    return duplicate ? '' : row;
}

function servicePrescriptionWritten(values: Readonly<Record<string, string>>, quoted: string, body: string, start: number): boolean {
    const { category, priority, requestReference, serviceName = '' } = values;
    if (![undefined, '', 'other', dossierServiceItemCategory(serviceName)].includes(category)) return false;
    const order = quoted.replace(/\bquesito\b[^;\n.]*/giu, '');
    const priorities = [...order.matchAll(PRIORITY)];
    if (Boolean(priority) !== Boolean(priorities.length) || priorities.some(match => match[1].toUpperCase() !== priority
        || ALTERNATIVE_PRIORITY.test(order.slice(match.index + match[0].length)))) return false;
    if (requestReference && !order.match(/[\p{L}\p{N}]+(?:[./-][\p{L}\p{N}]+)*/gu)?.includes(requestReference)) return false;
    const before = body.startsWith(quoted, start) ? sentenceBefore(body, start) : [];
    const tokens = preparedTokens(order);
    const passage = tokens.map(token => token.text);
    const endOfItem = (item: string, from = 0) => {
        const wanted = words(item);
        const end = contiguous(passage, wanted, from);
        const first = end - wanted.length;
        return wanted.length && first >= 0 && !before.concat(passage.slice(from, first)).some(word => ORDER_EXCLUSION.has(word))
            && sameClinicalText(item, order.slice(tokens[first].start, tokens[end - 1].end)) ? end : -1;
    };
    let from = 0;
    return endOfItem(serviceName) > 0 && dossierServiceItems(values.items).every(item => (from = endOfItem(item, from)) > 0);
}

function parsedFields({ kind, origin, negated, evidence, values, cdaEvidence }: DossierFact) {
    return JSON.stringify([kind, origin, negated, evidence?.unit, evidence?.start, evidence?.end, evidence?.excerpt,
        Object.keys(values).sort().map(key => [key, values[key]]), cdaEvidence]);
}

export function dossierFieldRecheck(exemptionCodes: ReadonlySet<string>) {
    let parsed: { source: string; layout: string; facts: Map<string, DossierFact> } | undefined;
    return (fact: DossierFact, text: string | null, units: readonly DossierUnit[], date: string | null = null, fileName = ''): DossierFact => {
        if (!PARSER_ELIGIBLE.has(fact.origin)) return recheckPrepared(fact, text, units, date, exemptionCodes, fileName);
        const missing = { ...fact, values: { ...fact.values, preparedCheck: 'value_missing' } };
        if (text === null || !fact.evidence) return missing;
        const layout = JSON.stringify([date, units]);
        if (parsed?.source !== text || parsed.layout !== layout) {
            const { facts } = extractDossierCandidates({ fileName: '', text, units, documentDate: date, exemptionCodes });
            parsed = { source: text, layout, facts: new Map(facts.map(item => [item.factId, item])) };
        }
        const source = parsed.facts.get(fact.factId);
        if (!source || !preparedFactEligible(source, exemptionCodes) || parsedFields(fact) !== parsedFields(source)) return missing;
        if (fact.kind === 'diagnosis') {
            const { unit, start, end } = fact.evidence;
            const context = contextAcrossPage(fact.kind, fact.values, text, units, units.find(row => row.index === unit)!, start, end);
            if (context.doubtful || contextReview(context)) return missing;
        }
        return fact;
    };
}

function recheckPrepared(fact: DossierFact, text: string | null, units: readonly DossierUnit[], date: string | null,
    exemptionCodes: ReadonlySet<string>, fileName: string): DossierFact {
    const { values, evidence, kind, origin } = fact;
    if (origin !== 'prepared') return fact;
    if (fact.decidedBy === 'accept_verified' && !preparedFactEligible(fact, exemptionCodes, true))
        return decideByPhysician(fact, 'pending');
    if (!VERIFIED_CHECKS.has(values.preparedCheck)) return fact;
    const unit = units.find(candidate => candidate.index === evidence?.unit);
    if (text !== null && unit && evidence) {
        const { start, end } = evidence;
        const heard = dictatedTherapy(kind, fileName, values, text, unit.start + start, unit.start + end), body = unitText(heard, unit);
        if (kind === 'diagnosis' && (![start, end].every(Number.isSafeInteger) || start < 0 || start >= end || end > body.length))
            return { ...fact, values: { ...values, preparedCheck: 'value_missing' } };
        const context = contextAcrossPage(kind, values, heard, units, unit, start, end);
        const tokens = preparedTokens(body.slice(start, end));
        const temporality = values.temporality?.replace(NOT_RECENT, '') ?? '';
        const fields = verifyPreparedFields(kind, { ...values, temporality }, tokens.map(token => token.text), { body, start, end, date, context });
        if (fields.negated && !fact.negated) fields.check = 'value_missing';
        if (context.doubtful && !declaresDoubt(values.certainty)) fields.check = 'value_missing';
        const narrative = words(values.text);
        if (NARRATIVE.has(kind) && (tokens.length !== narrative.length || quoteDifferences(tokens, 0, narrative) > Math.max(1, Math.floor(narrative.length / 6)))) fields.check = 'value_missing';
        if (end <= body.length && fields.check === 'ok' && !fields.drop.length) return fact;
    }
    return { ...fact, values: { ...values, preparedCheck: text === null ? 'no_text' : 'value_missing' } };
}

function quoteDifferences(tokens: readonly Token[], start: number, wanted: readonly string[]) {
    let differences = 0;
    for (const [index, word] of wanted.entries()) {
        const actual = tokens[start + index]?.text;
        if (actual === word) continue;
        if (!actual || !withinOneEdit(actual, word)) return Infinity;
        differences += 1;
    }
    return differences;
}

function contiguous(passage: readonly string[], wanted: readonly string[], from = 0): number {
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
        let at = start;
        if (long.every(word => (at = passage.indexOf(word, at) + 1) > 0) && at <= start + long.length * 3 + 2) return at;
    }
    return -1;
}

const DIAGNOSIS_BREAK = /[,;•]|\b(?:e|ed|oppure|mentre)\b/iu;
const DIAGNOSIS_CODE = /[\p{L}\p{N}]+(?:[./&-][\p{L}\p{N}]+)*/gu;
const LATERALITY = /\b(?:dx|sx|sn|ds|destr[oaie]|sinistr[oaie]|bilateral[ei])\b/iu;
const CODE_END = /^(?:\s*(?:$|[).|])|(?: {2,}|\t+)\d{1,2}[/.-]\d{1,2}[/.-]\d{4}\s*$)/iu;

function layoutColumn(body: string, start: number, end: number) {
    const lineStart = body.lastIndexOf('\n', start - 1) + 1;
    const column = start - lineStart;
    if (column > 0 && !/(?:^| {2,})$/u.test(body.slice(lineStart, start))) return null;
    const cells: string[] = [];
    for (const line of body.slice(lineStart, end).split(/\r?\n/u)) {
        if (column > 0 && line.length > column && line[column - 1] !== ' ') return null;
        const cell = line.slice(column).split(/ {2,}/u, 1)[0];
        if (!cell || cell.startsWith(' ')) return null;
        cells.push(cell);
    }
    return cells.length > 1 ? cells.join(' ') : null;
}

function diagnosisCodeEnd(tail: string, date?: string) {
    if (CODE_END.test(tail)) return true;
    const label = /^[ \t]+ICD[- ]?(?:9|10|11)(?:[ \t]+(?:confermat[oa]|(\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4})))?\.?\s*$/iu.exec(tail);
    if (!label) return false;
    const dates = writtenIsoDates(label[1] ?? '');
    return !dates.has(null) && (!date || !dates.size || dates.has(date));
}

function diagnosisPassage(values: Readonly<Record<string, string>>, body: string, start: number, end: number): string | null {
    const tokens = preparedTokens(body.slice(start, end));
    const name = words(values.description);
    const to = contiguous(tokens.map(token => token.text), name);
    const firstToken = tokens[to - name.length];
    const lastToken = tokens[to - 1];
    if (!firstToken || !lastToken) {
        const column = layoutColumn(body, start, end);
        return column === null ? null : diagnosisPassage(values, column, 0, column.length);
    }
    const first = start + firstToken.start;
    const last = start + lastToken.end;
    const { passage, after } = clinicalSentence(body, first, first);
    if (last - first > after.length || /[;•|]/u.test(body.slice(first, last))) return null;
    const left = passage.slice(0, passage.length - after.length).split(DIAGNOSIS_BREAK).at(-1) ?? '';
    const right = after.slice(last - first).split(DIAGNOSIS_BREAK, 1)[0] ?? '';
    if ([left, right].some(side => LATERALITY.test(side))) return null;
    const phrase = left + body.slice(first, last) + right;
    const code = values.code?.toUpperCase();
    if (code) {
        const labels = phrase.matchAll(/\bICD[- ]?(9|10|11)\b/giu);
        if (Array.from(labels).some(label => values.system !== 'ICD-' + label[1])) return null;
        if (!/\d/u.test(code) || /^ICD[- ]?(?:9|10|11)$/u.test(code)) return null;
        const written = [...phrase.matchAll(DIAGNOSIS_CODE)].some(match => {
            const from = first - left.length + match.index;
            const until = from + match[0].length;
            if (from < start || until > end || match[0].toUpperCase() !== code) return false;
            if (until > first && (from < last || !diagnosisCodeEnd(phrase.slice(match.index + match[0].length), values.date))) return false;
            const gap = until <= first ? body.slice(until, first) : body.slice(last, from);
            return /^[\s():|–—-]*(?:ICD[- ]?(?:9|10|11)(?:\s*:)?\s*)?$/iu.test(gap);
        });
        if (!written) return null;
    }
    return phrase;
}

function aidWritten(values: Readonly<Record<string, string>>, quote: string) {
    const { category = 'standard', status = 'prescribed' } = values;
    const name = words(values.description);
    return name.length > 0 && quote.split(AID_SEPARATOR).some(item => {
        const passage = words(item);
        const matches = name.some(isNumber) ? contiguous(passage, name) >= 0 || passage.join(' ').replace(AID_COUNT, '$2 $1') === name.join(' ')
            : name.every(word => passage.includes(word));
        return matches && contiguous(passage, words(values.isoCode)) >= 0
            && !/\b(?:non|mai)\s+(?:(?:è|sono|stat[oaie]|ancora|mai)\s+)*(?:consegnat|fornit|collaudat|autorizzat|prescri)/iu.test(item)
            && status === (prostheticStatusOf(item) || 'prescribed')
            && (['standard', 'other'].includes(category) || AID_CATEGORY.get(category)?.test(item));
    });
}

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

const SCORE_NUMBER = String.raw`(?:\+(?=\d))?(${BOUND})(?![\p{L}\p{N}]|[.,]\d)`;
const SCALE_SCORE = new RegExp(String.raw`^[ \t:=|*]*(?:,?[ \t]*(?:punteggio(?:[ \t]+totale)?|totale|score)(?:[ \t]+di)?[ \t:=|*]*)?`
    + String.raw`${SCORE_NUMBER}(?:(?:[ \t]+punti)?[ \t]*(?:/|su)[ \t]*${SCORE_NUMBER})?`, 'iu');
const NARRATIVE_DOUBT = new RegExp(SOURCE_DOUBT.source + String.raw`|\b(?:incert[oa]|ipotetic[oa]|da\s+valutare|non\s+confermat[oa])\b`, 'iu');
const scaleText = (text = '') => text.replace(/−/gu, '-').replace(/([+-])[ \t]+(?=\d)/gu, '$1');
const scaleTerms = (text: string) => scaleText(text).toLowerCase().match(/[+-]?\d+(?:[.,]\d+)?|[\p{L}\p{M}]+|[/<>≤≥]/gu) ?? [];

/**
 * Controllo posizionale dei campi sul passo del documento (parole del testo di MediFlow):
 * il soggetto del fatto (farmaco, esame, scala, diagnosi) e poi i suoi valori, nell'ordine
 * in cui il documento li scrive. Un valore preso da una riga vicina non passa.
 */
export function verifyPreparedFields(kind: DossierFactKind, values: Readonly<Record<string, string>>, passage: readonly string[], source?: { body: string; start: number; end: number; context?: ClinicalContext | undefined; date?: string | null | undefined }): PreparedFieldCheck {
    const out: PreparedFieldCheck = { check: 'ok', negated: false, notes: [], drop: [] };
    const fail = (check: PreparedFieldCheck['check']) => ({ ...out, check });
    if (['dosage', 'value', 'scaleTotal', 'scaleMax', 'percentage'].some(field => FOREIGN_DIGITS.test(values[field] ?? ''))) return fail('value_missing');
    const { body = passage.join(' '), start: quoteStart = 0, end: quoteEnd = body.length } = source ?? {};
    const quote = kind === 'service_prescription' ? servicePassage(body, quoteStart, quoteEnd, values.serviceName) : body.slice(quoteStart, quoteEnd);
    const context = source?.context ?? clinicalFactContext(kind, values, body, quoteStart, quoteEnd);
    let datePassage: string | null = null;
    for (const field of ['temporality', 'clinicalQuestion', 'text'] as const) {
        const value = values[field];
        if (!value || (field === 'text' && kind !== 'reported_scale')) continue;
        if (contiguous(words(field === 'temporality' ? clinicalSentencesAround(body, quoteStart, quoteEnd) : quote), words(value)) >= 0) continue;
        out.notes.push(`${PROPOSED_TEXT_LABELS[field]} proposto, non scritto nel documento: ${value}.`);
        out.drop.push(field);
    }
    const retainedText = out.drop.includes('text') ? '' : values.text ?? '';
    switch (kind) {
        case 'therapy': {
            const drug = words(values.drugName);
            const end = contiguous(passage, drug);
            if (end < 1) return fail('value_missing');
            const subjectAt = end - drug.length;
            const tokens = clinicalTokens(quote);
            const { after } = clinicalSentence(body, quoteStart + tokens[subjectAt]!.start, quoteStart + tokens[end - 1]!.end);
            const numbers = words(values.dosage).filter(isNumber);
            if (firstNumbersAfter(passage, end, numbers) < 0 || firstNumbersAfter(words(after), 0, numbers) < 0) return fail('value_missing');
            if (values.status === 'active' && context.suspended) return fail('status_conflict');
            if (values.status === 'suspended' && !context.suspended) return fail('value_missing');
            if (source && !therapyDosageWritten(values, quote)) return fail('value_missing');
            const principle = words(values.activePrinciple);
            if (contiguous(drug, principle) < 0) {
                const near = contiguous(passage.slice(Math.max(0, subjectAt - 6), end + 6), principle) >= 0;
                if (!near) { out.notes.push(`Principio attivo proposto, non scritto nel documento accanto al farmaco: ${values.activePrinciple}.`); out.drop.push('activePrinciple'); }
            }
            break;
        }
        case 'observation': {
            if (source && !dossierObservationFieldsWritten(values, body, quoteStart, quoteEnd)) return fail('value_missing');
            const display = words(values.display);
            const end = contiguous(passage, display);
            if (end < 1) return fail('value_missing');
            const value = words(values.value);
            const valueEnd = value.some(isNumber) ? firstNumbersAfter(passage, end, value.filter(isNumber)) : contiguous(passage.slice(0, end + 4), value, end);
            if (valueEnd < 0) return fail('value_missing');
            const unit = words(values.unit);
            if (contiguous(passage.slice(0, valueEnd + unit.length + 2), unit, valueEnd) < 0) return fail('value_missing');
            break;
        }
        case 'reported_scale': {
            const tokens = preparedTokens(quote);
            const last = tokens[contiguous(tokens.map(t => t.text), words(values.scaleName)) - 1];
            const score = source && last && SCALE_SCORE.exec(scaleText(quote.slice(last.end)));
            if (!score || score[1] !== values.scaleTotal || (values.scaleMax && score[2] !== values.scaleMax)) return fail('value_missing');
            if (contiguous(scaleTerms(quote), scaleTerms(retainedText)) < 0) return fail('value_missing');
            break;
        }
        case 'diagnosis':
        case 'exemption':
            if (contiguous(passage, words(values.code)) < 0 || inOrder(passage, words(values.description)) < 0) return fail('value_missing');
            if (kind === 'diagnosis') {
                datePassage = diagnosisPassage(values, body, quoteStart, quoteEnd);
                if (!datePassage) return fail('value_missing');
            }
            break;
        case 'service_prescription':
            if (!servicePrescriptionWritten(values, quote, body, quoteStart)) return fail('value_missing');
            break;
        case 'prosthetic':
            if (!aidWritten(values, quote)) return fail('value_missing');
            break;
        case 'anamnesis':
            if (values.subject !== 'familiare' && passage.some(word => legacyPreparedFamily.test(word))) return fail('subject_conflict');
            break;
        case 'assessment': case 'care_context': case 'document_entry': case 'imaging_report': break;
        case 'invalidity':
            if (invalidityNegations(clinicalSentencesAround(body.replaceAll(';', '\n'), quoteStart, quoteEnd)) !== invalidityNegations(values.text ?? quote)) return fail('value_missing');
            if (values.percentage && !percentageWritten(values.percentage, quote)) return fail('value_missing');
            if (values.allowance && !ALLOWANCE.get(values.allowance)?.test(quote)) return fail('value_missing');
    }
    if (kind !== 'invalidity' && QUALIFIERS_WRITTEN.has(kind) && NARRATIVE_DOUBT.test(clinicalSentencesAround(body, quoteStart, quoteEnd))
        && !NARRATIVE_DOUBT.test(values.certainty || retainedText)) return fail('value_missing');
    if (source?.date !== undefined) {
        const dates = writtenIsoDates(datePassage ?? (kind === 'service_prescription' ? quote : clinicalSentencesAround(body, quoteStart, quoteEnd)));
        const missing = ['date', 'observedAt', 'prescribedAt', 'endDate'].map(field => values[field]).filter(value => value && value !== source.date && !dates.has(value));
        if (missing.length) { out.notes.push(`Data proposta, non scritta nel passo: ${missing.join(', ')}.`); return fail('value_missing'); }
    }
    if (!structuredContextApplies(kind)) return out;
    if (values.subject !== 'familiare' && context.family) return fail('subject_conflict');
    out.negated = context.negated;
    return out;
}

const PAGE_MARKER_LINE = /^## Pagina \d+\r?\n/u;

function contextAcrossPage(kind: DossierFactKind, values: Readonly<Record<string, string>>, text: string, units: readonly DossierUnit[], unit: DossierUnit, start: number, end: number) {
    const body = unitText(text, unit);
    const read = (source: string, from: number, to: number) => ({
        ...clinicalFactContext(kind, values, source, from, to),
        doubtful: kind === 'diagnosis' && doubtfulDiagnosis(source, from, to),
    });
    const previous = units.find((candidate) => unit.kind === 'page' && candidate.index === unit.index - 1);
    if (!previous) return read(body, start, end);
    const page = body.replace(PAGE_MARKER_LINE, '');
    const tail = unitText(text, previous).replace(PAGE_MARKER_LINE, '').replace(/\s*$/u, '\n');
    const shift = tail.length - body.length + page.length;
    return read(tail + page, start + shift, end + shift);
}

function sentenceBefore(body: string, start: number): string[] {
    return words(body.slice(0, start).split(/\n|[.;!?](?=\s)/u).at(-1));
}

function percentageWritten(percentage: string, excerpt: string): boolean {
    const number = words(percentage).find(isNumber);
    if (!number) return false;
    return new RegExp(`(?:^|[^0-9.,])${number.replace(/[.,]/gu, '[.,]')}\\s*(?:%|per\\s*cento)`, 'iu').test(excerpt);
}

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

function notFuture(value: string | null | undefined, now: Date): string | null {
    return value && validIso(value) && daysBetween(value, now) >= 0 ? value : null;
}

export function stableFactId(sha: string, item: PreparedFactInput, evidence: DossierEvidence | null, text: string | null, units: readonly DossierUnit[]): string {
    const { quote = '' } = item;
    if (item.kind !== 'therapy') return `p-${dossierFactId(item.kind, 0, 0, { ...item.values, quote, source: sha })}`;
    const unit = units.find(candidate => candidate.index === evidence?.unit);
    const line = text && unit && evidence ? unitText(text, unit).slice(0, evidence.start).split(/\r\n?|\n/).length - 1 : 0;
    const name = identityName(item.values.drugName);
    const drug = identityName(item.values.activePrinciple || item.values.drugName);
    return `p-${dossierFactId(item.kind, evidence?.unit ?? 0, line, {
        source: sha, ...(!evidence && { passage: JSON.stringify(quote) }),
        drug, ...(name !== drug && { name }),
        dosage: normalizeDosage(item.values.dosage || DOSAGE_NOT_STATED),
    })}`;
}

/**
 * Converte le proposte preparate in fatti del dossier. Le proposte dei parser restano
 * tutte: l'accettazione in blocco rifiuta solo quelle che un fatto preparato accettato
 * sostituisce. Le proposte preparate uguali a una proposta codificata del parser non si ripetono.
 */
export function preparedDossierFacts(input: PreparedFactsInput): PreparedFactsResult {
    const { source, text, units, now } = input;
    const documentDate = input.documentDate ?? notFuture(source.documentDate, now);
    const date = documentDate ?? '';
    const notes: string[] = [];
    if (!input.documentDate && source.documentDate && !documentDate) notes.push('La data del documento proposta dall’estrazione è futura o non valida: ignorata.');
    const codedParser = input.parserFacts.filter((fact) => PARSER_ELIGIBLE.has(fact.origin) && (fact.origin !== 'parser:lab' || Boolean(fact.values.code)));
    const facts: DossierFact[] = [];
    const ids = new Set<string>();
    const representedParserFacts = new Set<string>();
    const uncoded = new Set<string>();
    for (const item of source.facts) {
        const { quote: originalQuote = '' } = item;
        const values: Record<string, string> = { ...item.values };
        if (structuredContextApplies(item.kind)) {
            delete values.contextReview;
            delete values.documentedSuspension;
        }
        const factNotes: string[] = [];
        const derivedTemporality: string[] = [];
        for (const field of Object.keys(values)) if (DATE_FIELDS.has(field) && !notFuture(values[field], now)) delete values[field];
        switch (item.kind) {
            case 'therapy': {
                delete values.confirmedStartDate;
                delete values.startDateSource;
                if (values.startDate) values.proposedStartDate = values.startDate;
                values.startDate = '';
                values.dosage ||= DOSAGE_NOT_STATED;
                if (!['active', 'suspended', 'completed'].includes(values.status ?? '')) values.status = 'completed';
                if (values.status === 'active' && (!date || daysBetween(date, now) > PREPARED_ACTIVE_THERAPY_MAX_AGE_DAYS)) {
                    values.status = 'completed';
                    derivedTemporality.push(THERAPY_NOT_RECENT);
                }
                break;
            }
            case 'observation': {
                values.observedAt ||= date;
                delete values.code; delete values.unitCode;
                const { value = '', display = '', unit = '' } = values;
                const quantity = parseClinicalQuantity(value);
                const catalogValue = quantity && quantity.qualifier !== '='
                    ? value.replace(/^(?:[<>]=?|[≤≥])\s*/u, '') : value;
                const coded = catalogObservationCode(display, unit, catalogValue);
                if (!coded) {
                    uncoded.add(display.trim() || 'Esame senza nome');
                    continue;
                }
                values.code = coded.code; values.unitCode = coded.unitCode; values.codeSource = 'catalogo locale: nome e unità coincidenti';
                break;
            }
            case 'diagnosis': {
                values.description = diagnosisName(values.description);
                if (!values.description) continue;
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
        else {
            const narrative = NARRATIVE.has(item.kind);
            if (narrative) values.title = NARRATIVE_TITLES[item.kind]!;
            const quote = narrative ? values.text : originalQuote;
            const anchor = anchorPreparedQuote(text, units, quote ?? '');
            if (narrative && anchor?.words.length !== words(quote).length) {
                evidence = anchorPreparedQuote(text, units, originalQuote)?.evidence ?? null;
                check = 'paraphrase';
            } else if (!anchor) check = !quote ? 'no_quote' : quoteLongEnough(quote) ? 'not_found' : 'short_quote';
            else {
                evidence = anchor.evidence;
                const { start, end } = evidence;
                const unit = units.find(candidate => candidate.index === anchor.evidence.unit)!;
                const heard = dictatedTherapy(item.kind, source.fileName, values, text, unit.start + start, unit.start + end);
                const body = unitText(heard, unit);
                const context = structuredContextApplies(item.kind) ? contextAcrossPage(item.kind, values, heard, units, unit, start, end) : undefined;
                const spoken = heard === text ? anchor.words : words(body.slice(start, end));
                const fields = verifyPreparedFields(item.kind, values, spoken, { body, start, end, context, date });
                negated = !narrative && (context?.negated ?? sentenceBefore(body, start).some((word) => legacyPreparedNegation.has(word)));
                if (context) {
                    const declaredSuspension = item.kind === 'therapy' && isHistoricalTherapy(item.values.status);
                    if (context.suspended && declaredSuspension) values.documentedSuspension = 'true';
                    const review = contextReview(context, declaredSuspension);
                    if (review) values.contextReview = review;
                }
                if (!declaresDoubt(values.certainty) && context?.doubtful) {
                    values.certainty = 'incerta';
                    factNotes.push('Il documento esprime un dubbio su questa diagnosi.');
                }
                for (const field of fields.drop) delete values[field];
                factNotes.push(...fields.notes);
                check = fields.check === 'ok' ? (anchor.match === 'exact' ? 'verified' : 'approximate') : fields.check;
            }
        }
        if (derivedTemporality.length) values.temporality = [values.temporality, ...derivedTemporality].filter(Boolean).join('; ');
        if (item.kind === 'therapy' && values.activePrinciple && !VERIFIED_CHECKS.has(check)) {
            factNotes.push(`Principio attivo proposto: ${values.activePrinciple}.`);
            delete values.activePrinciple;
        }
        if (item.kind === 'diagnosis' && (item.hasDiagnosisCodeProposal || values.proposedCode)) {
            const verified = VERIFIED_CHECKS.has(check);
            const writtenCodes: readonly string[] = evidence?.excerpt.toUpperCase().match(DIAGNOSIS_CODE) ?? [];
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
        if (check !== 'value_missing'
            && codedParser.some((fact) => fact.kind === item.kind && sameIdentity(fact, values))) continue;
        const factId = stableFactId(source.sha256, item.kind === 'therapy' ? { ...item, values } : item, evidence, text, units);
        if (ids.has(factId)) continue;
        ids.add(factId);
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

function sameSubject(left: DossierFact, right: DossierFact): boolean {
    const field = SUBJECT_FIELD[left.kind];
    if (!field) return false;
    const a = words(left.values[field]).filter((word) => word.length >= 4); const b = words(right.values[field]).filter((word) => word.length >= 4);
    if (!Math.min(a.length, b.length)) return false;
    return a.every((word) => b.includes(word)) || b.every((word) => a.includes(word));
}

function sameIdentity(fact: DossierFact, values: Record<string, string>): boolean {
    const v = fact.values;
    switch (fact.kind) {
        case 'diagnosis': return Boolean(v.code && values.code) && v.code.toUpperCase() === values.code.toUpperCase();
        case 'exemption': return v.code?.toUpperCase() === values.code?.toUpperCase();
        case 'observation': return v.code === values.code && v.observedAt === values.observedAt
            && words(v.value).join(' ') === words(values.value).join(' ') && sameClinicalValue(v.value, values.value);
        default: return false;
    }
}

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
const KEPT_DECISIONS = new Set<DossierFact['decision']>(['accepted', 'already_present']);
const OUTSIDE_BULK = new Set<DossierFact['origin']>(['parser:document', 'manual']);
const AUTOMATIC_READING = new Set<DossierFact['origin']>(['parser:lab', 'parser:icd', 'parser:exemption', 'parser:section', 'parser:scale']);

export const BULK_NOTE = {
    automaticReading: 'Lettura automatica non verificata.',
    supersededByPrepared: 'Sostituita dall’estrazione preparata verificata dello stesso tipo.',
    supersededBySummary: 'Sostituita dalla sintesi accettata; il testo completo resta nell’allegato.',
} as const;

export const isPreparedSummary = (fact: DossierFact) =>
    fact.kind === 'document_entry' && fact.origin === 'prepared' && fact.values.preparedCheck === 'summary';

/** Una proposta entra nel blocco solo se verificabile sulla fonte (la sintesi solo su richiesta esplicita). */
export function preparedFactEligible(fact: DossierFact, exemptionCodes: ReadonlySet<string>, includeSummaries = false): boolean {
    if (fact.values.proposedCode || fact.negated || dossierFactBlockers(fact, { exemptionCodes, askPhysician: ['startDate'] }).length) return false;
    if (fact.origin === 'parser:icd') return fact.kind === 'diagnosis' && Boolean(fact.evidence && fact.values.code)
        && !declaresDoubt(fact.values.certainty) && fact.values.preparedCheck === undefined;
    if (fact.origin === 'prepared') {
        if (isPreparedSummary(fact)) return includeSummaries;
        if (fact.kind === 'service_prescription' && dossierServiceItems(fact.values.items).some(name =>
            dossierServiceItemCategory(name) === 'other' && !(fact.values.category === 'other' && /^esame\s+(?!obiettivo\b)\p{L}/iu.test(name) && !SERVICE_SEPARATOR.test(name)))) return false;
        return Boolean(fact.evidence) && VERIFIED_CHECKS.has(fact.values.preparedCheck) && (QUALIFIERS_WRITTEN.has(fact.kind) || !declaresDoubt(fact.values.certainty));
    }
    return !fact.values.preparedCheck && PARSER_ELIGIBLE.has(fact.origin) && PARSER_ELIGIBLE_KINDS.has(fact.kind) && Boolean(fact.evidence);
}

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
    const heldForPhysician = (fact: DossierFact) => fact.kind === 'observation' || fact.negated || fact.values.preparedCheck === 'value_missing' || latestAppliedOutcome(record, fact.factId)?.outcome === 'uncertain'
        || input.conflicted.has(refOf(fact)) || input.assessment(refOf(fact))?.status === 'conflict'
        || fact.kind === 'diagnosis' && (['parser:icd', 'prepared'].includes(fact.origin)) && !preparedFactEligible(fact, input.exemptionCodes);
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
        if (fact.decision !== 'pending' || fact.values.proposedCode || OUTSIDE_BULK.has(fact.origin) || heldForPhysician(fact)) return fact;
        if (fact.origin === 'prepared' && ['value_missing', 'no_text'].includes(fact.values.preparedCheck)) return fact;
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
    const written = (fact: DossierFact) => isWrittenOutcome(latestAppliedOutcome(record, fact.factId)?.outcome);
    const summaries = first.filter(fact => isPreparedSummary(fact) && fact.decision === 'accepted');
    const keptPrepared = first.filter((fact) => fact.origin === 'prepared' && KEPT_DECISIONS.has(fact.decision) && !isPreparedSummary(fact));
    const facts = first.map((fact) => {
        if (fact.decision !== 'pending') return fact;
        if (fact.origin === 'parser:document') {
            if (summaries.some(written)) return supersede(fact, BULK_NOTE.supersededBySummary);
            if (!summaries.length && !dossierFactBlockers(fact, { exemptionCodes: input.exemptionCodes }).length) {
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
