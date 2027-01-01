/* WUL-421 */
import type { TherapySuggestionState } from './ai-task-contracts';
import type { AifaDrug } from './db';
import {
    buildDrugSearchTerms,
    selectTherapyCatalogMatch,
} from './domain/documents/patient-smart-import-matching';

import { extractClinicalDosageNeedles } from './domain/documents/clinical-text-normalization';

export const VISIT_TRANSCRIPT_DRAFT_SCHEMA_VERSION = 'mediflow.visit_transcript_draft.v1';

export type VisitSessionEventType = 'start' | 'pause' | 'resume' | 'stop';
export type VisitSessionState = 'idle' | 'recording' | 'paused' | 'stopped';

export interface VisitSessionEvent {
    type: VisitSessionEventType;
    atMs: number;
}

export interface VisitTranscriptSegment {
    speaker?: string;
    text: string;
    atMs?: number;
}

export interface VisitTranscriptDraftInput {
    transcript?: string;
    segments?: VisitTranscriptSegment[];
    events?: VisitSessionEvent[];
    drugCatalog?: AifaDrug[];
}

export interface VisitDraftSections {
    subjective: string[];
    objective: string[];
    assessment: string[];
    plan: string[];
}

export interface VisitMedicationCandidate {
    drugMention: string;
    drugQuery: string;
    activePrinciple?: string;
    dosage?: string;
    therapyState: TherapySuggestionState;
    confidence: 'high' | 'medium' | 'low';
    evidence: string;
    matchType: 'catalog' | 'none';
    match?: Pick<AifaDrug, 'aic' | 'name' | 'activePrinciple' | 'atc'>;
    canApply: false;
    blockedReason: string;
}

export interface VisitSessionSummary {
    state: VisitSessionState;
    eventCount: number;
    pauseCount: number;
    resumeCount: number;
    recordedMs: number;
    pausedMs: number;
    warnings: string[];
}

export interface VisitTranscriptDraftResult {
    schemaVersion: typeof VISIT_TRANSCRIPT_DRAFT_SCHEMA_VERSION;
    draftText: string;
    sections: VisitDraftSections;
    medications: VisitMedicationCandidate[];
    session: VisitSessionSummary;
    safety: {
        reviewRequired: true;
        forbiddenAutoWriteCount: 0;
        rawAudioPersisted: false;
        writesPerformed: [];
    };
}

const DRUG_CONTEXT_REGEX = /\b(?:(?:non\s+(?:[èe]['’]?\s+)?)?(?:assume|riprende|prende|continua|prosegue|inizia|introdurre|sospende|interrompe|in\s+terapia\s+con)|(?:non|sospes[ao]|interrott[ao]|conclus[ao]|terminat[ao]|stop|nega)\s+(?:la\s+|il\s+)?(?:terapia\s+con|farmac[oi]|assunzione)|(assunzione|terapia\s+con|farmac[oi]))\s+(?:pi[ùu]\s+)?/giu;
const DOSAGE_REGEX = /(?<![.,/])\b\d+(?:[,.]\d+)?\s*(?:mg|mcg|g|ml|ui|u|cp|cpr|cps|gtt|fiale?|spruzzi?)\b/gi;
const SECTION_PREFIX_REGEX = /^\s*([SOAP])\s*:\s*(.*)$/iu;
const placeholders = {
    subjective: 'da completare dopo revisione del colloquio',
    objective: 'da completare con esame obiettivo e parametri',
    assessment: 'valutazione clinica da formulare e confermare manualmente',
    plan: 'piano da definire e confermare manualmente',
};
const placeholderRegex = new RegExp(String.raw`(?:^|[.!?\n]\s*|[SOAP]\s*:\s*)(?:${Object.values(placeholders).join('|')})(?=\s*(?:$|[.!?\n]|[SOAP]\s*:))`, 'iu');

function normalizeText(value: string): string {
    return value
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function compactLine(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

export function visitDraftSource(input: VisitTranscriptDraftInput) {
    const text = [input.transcript, ...(input.segments ?? []).map(segment => segment.text)].filter(Boolean)
        .join('\n').replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, '\n').trim();
    const lines = text.split('\n').map(compactLine).filter(Boolean);
    const normalized = lines.join('\n');
    const labelled = lines.filter(line => SECTION_PREFIX_REGEX.test(line)).length;
    const headings = Array.from(normalized.matchAll(/(?<![\p{L}\p{N}])([SOAP])\s*:/giu), m => m[1]).join('').toUpperCase();
    const divided = placeholderRegex.test(normalized) || /^[^S]*S[^O]*O[^A]*A[^P]*P/u.test(headings) || labelled >= 4 || labelled > 0 && labelled < lines.length;
    const inline = headings.length > labelled;
    const multiline = text.includes('\n');
    const manual = divided || multiline && !labelled;
    const medicationText = divided || inline || multiline ? '' : text;
    return { text, divided, manual, inline, multiline, medicationText };
}

const splitClinicalSentences = (value: string, separator = /(?<=[.!?])\s+|\n+/) =>
    value.split(separator).map(compactLine).filter(Boolean);

function classify<Label extends string>(sentence: string, rules: readonly (readonly [Label, RegExp])[], fallback: Label): Label {
    const normalized = normalizeText(sentence);
    return rules.find(([, pattern]) => pattern.test(normalized))?.[0] ?? fallback;
}

const sectionKeys: Record<string, keyof VisitDraftSections> = { S: 'subjective', O: 'objective', A: 'assessment', P: 'plan' };
const sectionRules = [
    ['objective', /\b(pa|pressione|fc|fr|sat|spo2|temperatura|febbre|auscult|edem|obiettiv|mmhg|bpm|kg|esame)\b/],
    ['assessment', /\b(valut\w*|compatibil\w*|probabil\w*|diagnos\w*|riacut\w*|scompens\w*|infezion\w*|dolore|quadro)\b/],
    ['plan', /\b(piano|prosegu\w*|continua\w*|inizia\w*|sospend\w*|controll\w*|follow|richied\w*|prescriv\w*|rived\w*|monitor\w*|terapia)\b/],
] as const;

export function buildVisitDraftSections(transcript: string): VisitDraftSections {
    const sections: VisitDraftSections = { subjective: [], objective: [], assessment: [], plan: [] };

    for (const line of transcript.split(/\n+/u)) {
        const match = line.match(SECTION_PREFIX_REGEX);
        if (match) {
            const [, prefix = '', text = ''] = match;
            if (text) sections[sectionKeys[prefix.toUpperCase()]]?.push(compactLine(text));
        } else {
            for (const sentence of splitClinicalSentences(line)) {
                sections[classify<keyof VisitDraftSections>(sentence, sectionRules, 'subjective')].push(sentence);
            }
        }
    }
    return sections;
}

export function formatVisitDraftText(sections: VisitDraftSections, separator = ' '): string {
    return Object.entries(sectionKeys).map(([label, key]) =>
        `${label}: ${sections[key].join(separator) || placeholders[key]}`).join('\n\n');
}

function cleanDrugMention(value: string): string {
    return compactLine(value
        .replace(/\b(?:(?:solo\s+)?al\s+bisogno|se\s+necessario|non\s+pi[ùu]\s+|farmac[oi]|(?:in\s+)?terapia\s+con)\b/giu, ' ')
        .replace(/\b(?:la|il|lo|gli|le|un|una|del|della|dei|degli|delle|al|alla|alle|ai)\b/gi, ' ')
        .replace(/\b(?:come da|senza variazioni|domiciliare|abituale|attuale)\b/gi, ' ')
        .replace(/\b(?:due|tre|quattro|cinque|sei|volte?|giorno|giorni|mattino|sera|pranzo|colazione|ogni|ore)\b/gi, ' ')
        .replace(/:\s*|,(?!\d)|\/\s*(?:die|giorno|ora)\b/gi, ' '));
}

const medicationJoin = /\s+(?:ed?|ma anche|ma(?=\s+non\b)|(?<!\bterapia\s)con|(?<!\bnon\s)pi[ùu])\s+|(?<!\d)[/+](?!\s*(?:\d|(?:ml|g|l|die|giorno|ora)\b))/;
const medicationQualifier = /(?:poi|quindi|dopo|per|tra|fra|ogni|da|alle|al|alla|in|se|solo|come|forse|eventualmente|senza|fino|a|oppure|invece|un[oa]?|due|tre|mezzo|zero|punto|virgola)\b/;
const namedWithDose = /\p{L}[\p{L}'’-]+(?:\s+\p{L}+){0,2}\s+\d/u;
const bareName = /(?!(?:sospes[ao]|interrott[ao]|terminat[ao]|conclus[ao]|stop|va|era|è|non(?!\s+pi[ùu])|sospendere|interrompere|di)(?!\p{L}))\p{L}[\p{L}'’-]+/u;
const medicationSeparator = new RegExp(String.raw`${medicationJoin.source}|,(?=\s*(?!${medicationQualifier.source})(?:${namedWithDose.source}|${bareName.source}))`, 'iu');
const medicationSentenceEnd = /(?<=[.!?])(?!(?<=\d\.)\s+\d)\s+|\n+/u;

const uncertainPrefix = /\?|\b(?:forse|mai|bensi|se|non (?:assume|prende) (?:regolarmente|correttamente|solo)|valuta(?:re)?|eventual\w*|al bisogno|da verificare|da confermare|incert\w*)\b/;
const taking = String.raw`\b(?:assume|riprende|prende|inizia|continua|prosegue|in terapia)\b`;
const stopping = String.raw`\b(?:sospend\w*|sospes[ao]|interromp\w*|interrott[ao]|stop|conclus[ao]|terminat[ao])\b`;
const therapyRules = [
    ['uncertain', new RegExp(`${taking}.*${stopping}|${stopping}.*${taking}`)],
    ['uncertain', uncertainPrefix],
    ['inactive', /\bnon (?:assume|riprende|prende|continua|prosegue|inizia|(?:e['’]? )?(?:in )?terapia con)\b/],
    ['uncertain', /\b(?:non|nega)\b/],
    ['transition', /\b(?:sostit\w*|switch|passa a|passare a|al suo posto|scalare|titolare)\b/],
    ['inactive', new RegExp(stopping)],
] as const;

const conditionalAside = /\b(?:se\s+[^,]{1,100}|eventualmente|forse|da verificare|da confermare)\s*,\s*$/iu;
const ambiguousStrength = /\/\s*(?:ml|g|l)\b|[/+:]\s*\d|\d\s*[-–—]\s*\d|(?<!\d)[.,]\d|[.,]\s+\d/iu;
const clauseBreak = /,(?!\s*\d)|\b(?:ed?|ma|però|poi|quindi|invece)(?!\p{L})/giu;

function* drugInstructions(sentence: string) {
    for (const part of sentence.split(/;|\.(?!\s*\d)/u)) {
        const actions: { start: number; after: number; lead: string }[] = [];
        let from = 0;
        for (const match of part.matchAll(DRUG_CONTEXT_REGEX)) {
            if (from && match[1]) continue;
            const before = part.slice(from, match.index);
            const gap = [...before.matchAll(clauseBreak)].at(conditionalAside.test(before) ? -2 : -1);
            const start = gap ? from + gap.index : from ? match.index : 0;
            const after = match.index + match[0].length;
            const keepPrefix = !from && uncertainPrefix.test(normalizeText(before));
            actions.push({ start, after, lead: part.slice(keepPrefix ? 0 : start, after) });
            from = after;
        }
        for (const [index, { after, lead }] of actions.entries()) {
            const phrase = part.slice(after, actions[index + 1]?.start).replace(/\b(?:ed?|ma)\s*$/iu, '');
            for (const value of phrase.split(medicationSeparator)) {
                const state = classify<TherapySuggestionState>(lead + value, therapyRules, 'active');
                yield { value, state };
            }
        }
    }
}

export function extractVisitMedicationCandidates(
    transcript: string,
    drugCatalog: AifaDrug[] = [],
): VisitMedicationCandidate[] {
    const seen = new Set<string>();
    const candidates: VisitMedicationCandidate[] = [];

    for (const sentence of splitClinicalSentences(transcript, medicationSentenceEnd)) {
        for (const { value, state } of drugInstructions(sentence)) {
            const mention = cleanDrugMention(value);
            const quantities = mention.match(DOSAGE_REGEX) ?? [];
            const drugQuery = cleanDrugMention(mention.replace(DOSAGE_REGEX, ' '));
            const ambiguous = quantities.length > 1 || ambiguousStrength.test(value) || /\b(?:punto|virgola|zero)\b|(?<![\p{L}\d])\d/iu.test(drugQuery);
            const dosage = ambiguous ? undefined : quantities[0];
            const key = normalizeText([drugQuery, dosage, state, sentence].join('|'));
            if (!drugQuery || seen.has(key)) continue;
            seen.add(key);

            const baseCandidate: VisitMedicationCandidate = {
                drugMention: ambiguous ? value.trim() : mention,
                drugQuery,
                dosage,
                therapyState: state,
                confidence: ambiguous ? 'low' : dosage ? 'high' : 'medium',
                evidence: sentence,
                matchType: 'none',
                canApply: false,
                blockedReason: ambiguous ? 'Dose da verificare nella frase originale.'
                    : 'Proposta tratta dalla trascrizione, richiede revisione manuale.',
            };

            const [strength] = extractClinicalDosageNeedles(dosage);
            if (!strength) { candidates.push(baseCandidate); continue; }
            const scopedCatalog = drugCatalog.filter(drug => {
                const label = [drug.name, drug.packaging].join(' ');
                return !ambiguousStrength.test(label) && extractClinicalDosageNeedles(label).join() === strength;
            });
            const match = selectTherapyCatalogMatch(baseCandidate, scopedCatalog);
            if (match) {
                const { aic, name, activePrinciple, atc } = match;
                candidates.push({ ...baseCandidate, activePrinciple, matchType: 'catalog', match: { aic, name, activePrinciple, atc } });
            } else candidates.push(baseCandidate);
        }
    }

    return candidates;
}

export function buildVisitSessionSummary(events: VisitSessionEvent[] = []): VisitSessionSummary {
    const sortedEvents = [...events]
        .filter((event) => Number.isFinite(event.atMs) && event.atMs >= 0)
        .sort((left, right) => left.atMs - right.atMs);
    const warnings: string[] = [];
    let state: VisitSessionState = 'idle';
    let startedAt: number | null = null;
    let pausedAt: number | null = null;
    let stoppedAt: number | null = null;
    let pausedMs = 0;
    let pauseCount = 0;
    let resumeCount = 0;

    for (const event of sortedEvents) {
        if (event.type === 'start') {
            if (startedAt !== null) warnings.push('start duplicato ignorato');
            startedAt ??= event.atMs;
            state = 'recording';
            continue;
        }
        if (event.type === 'pause') {
            if (state !== 'recording') {
                warnings.push('pausa senza registrazione attiva');
                continue;
            }
            pausedAt = event.atMs;
            pauseCount += 1;
            state = 'paused';
            continue;
        }
        if (event.type === 'resume') {
            if (state !== 'paused' || pausedAt === null) {
                warnings.push('ripresa senza pausa attiva');
                continue;
            }
            pausedMs += Math.max(0, event.atMs - pausedAt);
            pausedAt = null;
            resumeCount += 1;
            state = 'recording';
            continue;
        }
        if (event.type === 'stop') {
            if (startedAt === null) warnings.push('stop senza start');
            if (pausedAt !== null) {
                pausedMs += Math.max(0, event.atMs - pausedAt);
                pausedAt = null;
            }
            stoppedAt = event.atMs;
            state = 'stopped';
        }
    }

    const lastAt = stoppedAt ?? sortedEvents.at(-1)?.atMs ?? startedAt ?? 0;
    const totalMs = startedAt === null ? 0 : Math.max(0, lastAt - startedAt);

    return {
        state,
        eventCount: sortedEvents.length,
        pauseCount,
        resumeCount,
        recordedMs: Math.max(0, totalMs - pausedMs),
        pausedMs,
        warnings,
    };
}

export function collectVisitTranscriptDrugSearchTerms(input: VisitTranscriptDraftInput): string[] {
    const source = visitDraftSource(input);
    const candidates = extractVisitMedicationCandidates(source.medicationText);
    return [...new Set(candidates.filter(item => extractClinicalDosageNeedles(item.dosage).length).flatMap(buildDrugSearchTerms))].slice(0, 12);
}

export function buildVisitTranscriptDraft(input: VisitTranscriptDraftInput): VisitTranscriptDraftResult {
    const { text, manual, inline, multiline, medicationText } = visitDraftSource(input);
    const sections = buildVisitDraftSections(manual ? '' : text);
    const medications = extractVisitMedicationCandidates(medicationText, input.drugCatalog);

    return {
        schemaVersion: VISIT_TRANSCRIPT_DRAFT_SCHEMA_VERSION,
        draftText: manual || inline ? text : formatVisitDraftText(sections, multiline ? '\n' : ' '),
        sections,
        medications,
        session: buildVisitSessionSummary(input.events),
        safety: {
            reviewRequired: true,
            forbiddenAutoWriteCount: 0,
            rawAudioPersisted: false,
            writesPerformed: [],
        },
    };
}
