import { foldText } from './domain/documents/dossier-step-entries-verifier';
import {
    synthesisDocumentSources,
    type PatientSummarySynthesisAbstention, type PatientSummarySynthesisLine, type PatientSummarySynthesisRequest, type PatientSummarySynthesisResponse,
} from './patient-summary-synthesis-contract';

export const PATIENT_SUMMARY_SYNTHESIS_VERIFICATION_SCHEMA = 'mediflow.patient-summary.synthesis.verification.v1' as const;

export type SynthesisSentenceDiscardCode =
    | 'summary_changed' | 'over_limit' | 'empty' | 'too_long' | 'no_citation' | 'line_unresolved' | 'line_not_related'
    | 'date_not_in_lines' | 'number_not_in_lines' | 'unit_not_in_lines'
    | 'missing_not_cited' | 'absence_as_negative' | 'missing_not_declared' | 'advice_not_in_lines';

export const SYNTHESIS_SENTENCE_DISCARD_MESSAGES: Readonly<Record<SynthesisSentenceDiscardCode, string>> = Object.freeze({
    summary_changed: 'Il riepilogo è cambiato dopo la scrittura del testo.',
    over_limit: 'La frase supera il numero di frasi ammesso.',
    empty: 'La frase è vuota.',
    too_long: 'La frase supera la lunghezza ammessa.',
    no_citation: 'La frase non cita alcuna riga.',
    line_unresolved: 'La frase cita una riga che non esiste in questa versione del riepilogo.',
    line_not_related: 'Una riga citata non riguarda la frase.',
    date_not_in_lines: 'Una data della frase non compare nelle righe citate.',
    number_not_in_lines: 'Un numero della frase non compare nelle righe citate.',
    unit_not_in_lines: 'Un’unità della frase non compare con quel numero nelle righe citate.',
    missing_not_cited: 'La frase parla di un dato mancante senza citare la riga che lo dichiara.',
    absence_as_negative: 'La frase rende un dato mancante come un negativo clinico.',
    missing_not_declared: 'La frase cita un dato mancante senza dire che manca.',
    advice_not_in_lines: 'La frase contiene un’indicazione che le righe citate non riportano.',
});

export type SynthesisDeclaredMissingDiscardCode = 'summary_changed' | 'line_unresolved' | 'not_missing_line';

export type VerifiedSynthesisSentence = Readonly<{
    index: number;
    text: string;
    lines: readonly number[];
    outcome: 'shown' | 'discarded';
    discard: Readonly<{ code: SynthesisSentenceDiscardCode; detail: string | null }> | null;
}>;

export type VerifiedDeclaredMissing = Readonly<{
    line: number;
    outcome: 'accepted' | 'discarded';
    discard: SynthesisDeclaredMissingDiscardCode | null;
}>;

export type PatientSummarySynthesisVerification = Readonly<{
    schemaVersion: typeof PATIENT_SUMMARY_SYNTHESIS_VERIFICATION_SCHEMA;
    sourceSignature: string;
    status: 'current' | 'stale';
    abstention: PatientSummarySynthesisAbstention;
    sentences: readonly VerifiedSynthesisSentence[];
    declaredMissing: readonly VerifiedDeclaredMissing[];
    counts: Readonly<{ shown: number; discarded: number }>;
}>;

export type PatientSummarySynthesisVerificationInput = Readonly<{
    request: PatientSummarySynthesisRequest;
    response: PatientSummarySynthesisResponse;
    currentSignature: string;
}>;

const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const MONTH_GROUP = `(${MONTHS.join('|')})`;

type CalendarMention = Readonly<{ year: number | null; month: number; day: number | null; start: number; end: number }>;

const validDay = (day: number, month: number) => month >= 1 && month <= 12 && day >= 1 && day <= 31;

function calendarMentions(text: string): CalendarMention[] {
    const found: CalendarMention[] = [];
    const overlaps = (start: number, end: number) => found.some(item => start < item.end && end > item.start);
    const add = (mention: CalendarMention) => {
        if (!overlaps(mention.start, mention.end)) found.push(mention);
    };
    for (const match of text.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/gu)) {
        const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (validDay(day, month)) add({ year, month, day, start: match.index, end: match.index + match[0].length });
    }
    for (const match of text.matchAll(/(?<![\d/.,-])(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?!\d)/gu)) {
        const [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (validDay(day, month)) add({ year, month, day, start: match.index, end: match.index + match[0].length });
    }
    for (const match of text.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})°?\\s+${MONTH_GROUP}(?:\\s+(\\d{4}))?(?!\\d)`, 'gu'))) {
        const month = MONTHS.indexOf(match[2]) + 1;
        add({ year: match[3] ? Number(match[3]) : null, month, day: Number(match[1]), start: match.index, end: match.index + match[0].length });
    }
    for (const match of text.matchAll(new RegExp(`${MONTH_GROUP}\\s+(\\d{4})(?!\\d)`, 'gu'))) {
        add({ year: Number(match[2]), month: MONTHS.indexOf(match[1]) + 1, day: null, start: match.index, end: match.index + match[0].length });
    }
    return found.sort((left, right) => left.start - right.start);
}

function blank(text: string, spans: readonly { start: number; end: number }[]): string {
    let result = text;
    for (const span of spans) result = result.slice(0, span.start) + ' '.repeat(span.end - span.start) + result.slice(span.end);
    return result;
}

const UNIT_ALIASES: Readonly<Record<string, string>> = {
    'mg/dl': 'mg/dl', 'mmol/l': 'mmol/l', 'g/dl': 'g/dl', 'pg/ml': 'pg/ml', 'ng/ml': 'ng/ml', 'u/l': 'u/l', 'ui/l': 'u/l', 'meq/l': 'meq/l',
    mmhg: 'mmhg', mcg: 'mcg', ug: 'mcg', 'µg': 'mcg', 'μg': 'mcg', microgrammi: 'mcg', mg: 'mg', milligrammi: 'mg', kg: 'kg', g: 'g', ml: 'ml',
    ui: 'ui', '%': '%', cp: 'cp', cpr: 'cp', compressa: 'cp', compresse: 'cp', bpm: 'bpm', mm: 'mm', cm: 'cm', gtt: 'gtt', gocce: 'gtt',
};
const UNIT_PATTERN = /^\s*(mg\/dl|mmol\/l|g\/dl|pg\/ml|ng\/ml|ui\/l|u\/l|meq\/l|mmhg|microgrammi|milligrammi|compresse|compressa|mcg|ug|µg|μg|mg|kg|ml|ui|cpr|cp|bpm|mm|cm|gtt|gocce|g|%)(?![a-z])/u;

type Quantity = Readonly<{ key: string; unit: string | null; literal: string; shortDate: Readonly<{ day: number; month: number }> | null }>;

const normalizeNumber = (value: string) => String(Number(value.replace(',', '.')));

function quantities(text: string): Quantity[] {
    const result: Quantity[] = [];
    for (const match of text.matchAll(/(?<![a-z0-9.,])([a-z]{0,3})(\d+(?:[.,]\d+)?(?:[:/]\d+(?:[.,]\d+)?)*)(?![\d])/gu)) {
        const [, prefix, number] = match;
        const parts = number.split(/([:/])/u);
        const key = prefix + parts.map(part => (part === ':' || part === '/' ? part : normalizeNumber(part))).join('');
        const after = text.slice(match.index + match[0].length);
        const unit = !prefix ? UNIT_PATTERN.exec(after)?.[1] : undefined;
        const short = /^(\d{1,2})\/(\d{1,2})$/u.exec(number);
        result.push({
            key, unit: unit ? UNIT_ALIASES[unit] ?? unit : null, literal: match[0],
            shortDate: !prefix && short && validDay(Number(short[1]), Number(short[2])) ? { day: Number(short[1]), month: Number(short[2]) } : null,
        });
    }
    return result;
}

type LineFacts = Readonly<{
    line: PatientSummarySynthesisLine;
    folded: string;
    words: readonly string[];
    dates: readonly CalendarMention[];
    quantities: readonly Quantity[];
}>;

const STOPWORDS = new Set(['della', 'dello', 'delle', 'degli', 'alla', 'alle', 'allo', 'agli', 'dalla', 'dalle', 'nella', 'nelle', 'nello', 'sulla',
    'sulle', 'come', 'anche', 'dopo', 'prima', 'sono', 'stato', 'stata', 'stati', 'state', 'essere', 'paziente', 'risulta', 'risultano', 'registrato',
    'registrata', 'registrati', 'registrate', 'scheda', 'nessun', 'nessuno', 'nessuna', 'corso', 'ultimo', 'ultima', 'presente', 'presenti', 'riga',
    'righe', 'questa', 'questo', 'quale', 'quali', 'mentre', 'oltre', 'entro', 'circa', 'ancora', 'sempre', 'ogni', 'giorno', 'giorni', 'volta', 'volte']);

const wordsOf = (folded: string) => (folded.match(/[a-z]{4,}/gu) ?? []).filter(word => !STOPWORDS.has(word));
const sameWord = (left: string, right: string) => left === right || (left.length >= 5 && right.length >= 5 && left.slice(0, 5) === right.slice(0, 5));

function lineBody(text: string): string {
    const separator = text.indexOf(': ');
    return separator === -1 ? text : text.slice(separator + 2);
}

function lineFacts(line: PatientSummarySynthesisLine): LineFacts {
    const folded = foldText([line.text, ...synthesisDocumentSources(line)].join(' · '));
    const body = foldText(lineBody(line.text));
    const dates = calendarMentions(folded);
    const own = line.date ? calendarMentions(line.date) : [];
    return {
        line, folded, words: wordsOf(body), dates: [...dates, ...own],
        quantities: [...quantities(blank(folded, dates)), ...own.map(date => ({ key: String(date.year), unit: null, literal: String(date.year), shortDate: null }))],
    };
}

function dateMatches(mention: Pick<CalendarMention, 'year' | 'month' | 'day'>, cited: readonly LineFacts[]): boolean {
    return cited.some(facts => facts.dates.some(date => date.month === mention.month
        && (mention.day === null || date.day === mention.day) && (mention.year === null || date.year === mention.year)));
}

const MISSING_STEMS_EXTRA: Readonly<Record<string, readonly string[]>> = { probl: ['diagn', 'patol'], terap: ['farma'] };
const MISSING_GENERIC = new Set(['registrato', 'registrata', 'registrate', 'registrati', 'leggibili', 'letto', 'letti', 'lette', 'registrazione', 'senza',
    'nessun', 'nessuno', 'nessuna', 'corso', 'data', 'dati', 'scheda', 'paziente', 'elenco']);

function missingStems(line: PatientSummarySynthesisLine): string[] {
    const words = (foldText(lineBody(line.text)).match(/[a-z]{4,}/gu) ?? []).filter(word => !MISSING_GENERIC.has(word));
    const stems = words.map(word => word.slice(0, 5));
    return [...new Set(stems.flatMap(stem => [stem, ...(MISSING_STEMS_EXTRA[stem] ?? [])]))];
}

const ABSENCE_CUE = /\b(?:nessun\w*|non|nega\w*|assent\w*|priv[oaie]|senza|manca\w*|negativ\w*)\b/u;
const ABSENCE_QUALIFIER = new RegExp([
    '\\bmanca\\w*', '\\bmancan\\w*',
    '\\bnon (?:\\w+ ){0,5}?(?:risult|registrat|document|dispon|not[aei]\\b|indicat|riportat|rilevat|annotat|pervenut|lett[aei]\\b|leggibil|present[ie] in scheda)',
    '\\bda (?:verificar|registrar|chieder|rilevar|raccoglier)',
    '\\bsenza (?:dat|registrazion|valor|informazion)',
    '\\bnessun\\w* (?:dat|voce|voci|valor|registrazion|informazion)',
    '\\bnessun\\w*(?: \\w+){1,4} (?:registrat|document|annotat|riportat|rilevat)',
].join('|'), 'u');
const ADVICE = /\b(?:si consiglia|consigli\w*|suggeri\w*|suggerisc\w*|raccomand\w*|si propone|occorre|bisogna|opportun\w*|iniziare|sospendere|ridurre|aumentare|modificare|rivalutare|valutare)\b/gu;

function citedFacts(index: ReadonlyMap<number, LineFacts>, lines: readonly number[]) {
    const cited: LineFacts[] = [];
    for (const number of lines) {
        const facts = index.get(number);
        if (!facts) return { unresolved: number } as const;
        cited.push(facts);
    }
    return { cited } as const;
}

function related(sentenceWords: readonly string[], sentenceDates: readonly CalendarMention[], sentenceQuantities: readonly Quantity[], facts: LineFacts): boolean {
    if (facts.words.some(word => sentenceWords.some(other => sameWord(word, other)))) return true;
    if (sentenceDates.some(date => dateMatches(date, [facts]))) return true;
    return sentenceQuantities.some(quantity => (quantity.unit || quantity.key.length >= 3) && facts.quantities.some(other => other.key === quantity.key));
}

type Discard = Readonly<{ code: SynthesisSentenceDiscardCode; detail: string | null }>;

function checkSentence(
    text: string, lines: readonly number[], request: PatientSummarySynthesisRequest, index: ReadonlyMap<number, LineFacts>,
    missingLines: readonly Readonly<{ number: number; stems: readonly string[] }>[],
): Discard | null {
    if (!text) return { code: 'empty', detail: null };
    if (text.length > request.limits.maxSentenceChars) return { code: 'too_long', detail: null };
    if (!lines.length) return { code: 'no_citation', detail: null };
    const resolved = citedFacts(index, lines);
    if ('unresolved' in resolved) return { code: 'line_unresolved', detail: String(resolved.unresolved) };
    const { cited } = resolved;
    const folded = foldText(text);
    const dates = calendarMentions(folded);
    const sentenceQuantities = quantities(blank(folded, dates));
    const words = wordsOf(folded);
    const unrelated = cited.find(facts => !related(words, dates, sentenceQuantities, facts));
    if (unrelated) return { code: 'line_not_related', detail: String(unrelated.line.number) };
    const missingDate = dates.find(date => !dateMatches(date, cited));
    if (missingDate) return { code: 'date_not_in_lines', detail: folded.slice(missingDate.start, missingDate.end) };
    for (const quantity of sentenceQuantities) {
        const matches = cited.flatMap(facts => facts.quantities.filter(other => other.key === quantity.key));
        if (!matches.length) {
            if (quantity.shortDate && dateMatches({ year: null, ...quantity.shortDate }, cited)) continue;
            return { code: quantity.shortDate ? 'date_not_in_lines' : 'number_not_in_lines', detail: quantity.literal };
        }
        if (quantity.unit && !matches.some(other => other.unit === quantity.unit)) return { code: 'unit_not_in_lines', detail: quantity.literal };
    }
    const absenceCue = ABSENCE_CUE.test(folded);
    const qualified = ABSENCE_QUALIFIER.test(folded);
    for (const missing of missingLines) {
        const mentions = words.some(word => missing.stems.some(stem => word.startsWith(stem)));
        const citesMissing = lines.includes(missing.number);
        if (!mentions && !citesMissing) continue;
        if (mentions && absenceCue && !citesMissing) return { code: 'missing_not_cited', detail: String(missing.number) };
        if (citesMissing && !qualified) return { code: absenceCue ? 'absence_as_negative' : 'missing_not_declared', detail: String(missing.number) };
    }
    const citedText = cited.map(facts => facts.folded).join(' \n ');
    const advice = [...folded.matchAll(ADVICE)].map(match => match[0]).find(cue => !citedText.includes(cue));
    if (advice) return { code: 'advice_not_in_lines', detail: advice };
    return null;
}

export function verifyPatientSummarySynthesis(input: PatientSummarySynthesisVerificationInput): PatientSummarySynthesisVerification {
    const { request, response } = input;
    const stale = request.sourceSignature !== input.currentSignature;
    const index = new Map(request.lines.map(line => [line.number, lineFacts(line)] as const));
    const missingLines = request.lines.filter(line => line.kind === 'missing').map(line => ({ number: line.number, stems: missingStems(line) }));
    const sentences = response.sentences.map((sentence, position): VerifiedSynthesisSentence => {
        const discard: Discard | null = stale ? { code: 'summary_changed', detail: null }
            : position >= request.limits.maxSentences ? { code: 'over_limit', detail: null }
                : checkSentence(sentence.text, sentence.lines, request, index, missingLines);
        return Object.freeze({ index: position, text: sentence.text, lines: sentence.lines, outcome: discard ? 'discarded' : 'shown', discard: discard ? Object.freeze(discard) : null });
    });
    const declaredMissing = response.declaredMissing.map((number): VerifiedDeclaredMissing => {
        const line = index.get(number)?.line;
        const discard: SynthesisDeclaredMissingDiscardCode | null = stale ? 'summary_changed' : !line ? 'line_unresolved' : line.kind !== 'missing' ? 'not_missing_line' : null;
        return Object.freeze({ line: number, outcome: discard ? 'discarded' : 'accepted', discard });
    });
    const shown = sentences.filter(sentence => sentence.outcome === 'shown').length;
    return Object.freeze({
        schemaVersion: PATIENT_SUMMARY_SYNTHESIS_VERIFICATION_SCHEMA,
        sourceSignature: request.sourceSignature,
        status: stale ? 'stale' : 'current',
        abstention: response.abstention,
        sentences: Object.freeze(sentences),
        declaredMissing: Object.freeze(declaredMissing),
        counts: Object.freeze({ shown, discarded: sentences.length - shown }),
    });
}

export function patientSummarySynthesisIsCurrent(verification: Pick<PatientSummarySynthesisVerification, 'sourceSignature' | 'status'>, currentSignature: string): boolean {
    return verification.status === 'current' && verification.sourceSignature === currentSignature;
}

export function shownSynthesisSentences(verification: PatientSummarySynthesisVerification, currentSignature: string): readonly VerifiedSynthesisSentence[] {
    if (!patientSummarySynthesisIsCurrent(verification, currentSignature)) return [];
    return verification.sentences.filter(sentence => sentence.outcome === 'shown');
}
