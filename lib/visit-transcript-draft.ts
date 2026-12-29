/* WUL-421 */
import type { TherapySuggestionState } from './ai-task-contracts';
import type { AifaDrug } from './db';
import {
    buildDrugSearchTerms,
    selectTherapyCatalogMatch,
} from './domain/documents/patient-smart-import-matching';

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

const MAX_TRANSCRIPT_CHARS = 12_000;
const DRUG_CONTEXT_REGEX = /\b(?:(non)\s+(?:[èe]\s+)?)?(?:(assume|prende|continua|prosegue|inizia|introdurre|sospende|interrompe)|assunzione|(?:in\s+)?terapia\s+con|farmac[oi])\s+(?:pi[ùu]\s+)?/giu;
const DOSAGE_REGEX = /(?<![.,/])\b\d+(?:[,.]\d+)?\s*(?:mg|mcg|g|ml|ui|u|cp|cpr|cps|gtt|fiale?|spruzzi?)\b/gi;
const SECTION_PREFIX_REGEX = /^\s*([SOAP])\s*[:\-]\s*(.+)$/i;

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

function normalizeTranscript(input: VisitTranscriptDraftInput): string {
    const fromSegments = (input.segments || [])
        .map((segment) => compactLine(segment.text || ''))
        .filter(Boolean)
        .join('\n');

    return [input.transcript, fromSegments]
        .filter(Boolean)
        .join('\n')
        .replace(/\r/g, '')
        .replace(/[ \t]+/g, ' ')
        .trim()
        .slice(0, MAX_TRANSCRIPT_CHARS);
}

const splitClinicalSentences = (value: string, separator = /(?<=[.!?])\s+|\n+/) =>
    value.split(separator).map(compactLine).filter(Boolean);

function addSectionLine(sections: VisitDraftSections, key: keyof VisitDraftSections, value: string) {
    const line = compactLine(value);
    if (line && !sections[key].includes(line)) {
        sections[key].push(line);
    }
}

function classify<Label extends string>(sentence: string, rules: readonly (readonly [Label, RegExp])[], fallback: Label): Label {
    const normalized = normalizeText(sentence);
    return rules.find(([, pattern]) => pattern.test(normalized))?.[0] ?? fallback;
}

const sectionRules = [
    ['objective', /\b(pa|pressione|fc|fr|sat|spo2|temperatura|febbre|auscult|edem|obiettiv|mmhg|bpm|kg|esame)\b/],
    ['assessment', /\b(valut\w*|compatibil\w*|probabil\w*|diagnos\w*|riacut\w*|scompens\w*|infezion\w*|dolore|quadro)\b/],
    ['plan', /\b(piano|prosegu\w*|continua\w*|inizia\w*|sospend\w*|controll\w*|follow|richied\w*|prescriv\w*|rived\w*|monitor\w*|terapia)\b/],
] as const;

export function buildVisitDraftSections(transcript: string): VisitDraftSections {
    const sections: VisitDraftSections = {
        subjective: [],
        objective: [],
        assessment: [],
        plan: [],
    };

    for (const line of transcript.split(/\n+/)) {
        const match = line.match(SECTION_PREFIX_REGEX);
        if (!match) continue;
        const [, prefix, text] = match;
        const key = prefix.toUpperCase() === 'S'
            ? 'subjective'
            : prefix.toUpperCase() === 'O'
                ? 'objective'
                : prefix.toUpperCase() === 'A'
                    ? 'assessment'
                    : 'plan';
        addSectionLine(sections, key, text);
    }

    if (Object.values(sections).some((items) => items.length > 0)) {
        return sections;
    }

    for (const sentence of splitClinicalSentences(transcript)) {
        addSectionLine(sections, classify<keyof VisitDraftSections>(sentence, sectionRules, 'subjective'), sentence);
    }

    return sections;
}

function sectionOrPlaceholder(lines: string[], placeholder: string): string {
    return lines.length > 0 ? lines.join(' ') : placeholder;
}

export function formatVisitDraftText(sections: VisitDraftSections): string {
    return [
        `S: ${sectionOrPlaceholder(sections.subjective, 'da completare dopo revisione del colloquio')}`,
        `O: ${sectionOrPlaceholder(sections.objective, 'da completare con esame obiettivo e parametri')}`,
        `A: ${sectionOrPlaceholder(sections.assessment, 'valutazione clinica da formulare e confermare manualmente')}`,
        `P: ${sectionOrPlaceholder(sections.plan, 'piano da definire e confermare manualmente')}`,
    ].join('\n\n');
}

function cleanDrugMention(value: string): string {
    return compactLine(value
        .replace(/\b(?:(?:solo\s+)?al\s+bisogno|se\s+necessario|farmac[oi]|(?:in\s+)?terapia\s+con)\b/giu, ' ')
        .replace(/\b(?:la|il|lo|gli|le|un|una|del|della|dei|degli|delle|al|alla|alle|ai)\b/gi, ' ')
        .replace(/\b(?:come da|senza variazioni|domiciliare|abituale|attuale)\b/gi, ' ')
        .replace(/\b(?:due|tre|quattro|cinque|sei|volte?|giorno|giorni|mattino|sera|pranzo|colazione|ogni|ore)\b/gi, ' ')
        .replace(/:|,(?!\d)/g, ' '));
}

const medicationSeparator = /\s+(?:ed?|(?<!\bterapia\s)con|pi[ùu])\s+|,(?=\s*\p{L}[\p{L}'’-]+(?:\s+\p{L}+){0,2}\s+\d)|(?<!\d)[/+](?!\s*\d)/iu;
const medicationSentenceEnd = /(?<=[.!?])(?!(?<=\d\.)\s+\d)\s+|\n+/u;

const therapyRules = [
    ['uncertain', /\?|\b(?:valuta(?:re)?|eventual\w*|se necessario|al bisogno|da verificare|da confermare|incert\w*)\b/],
    ['inactive', /\bnon (?:assume|prende|continua|prosegue|inizia|(?:e )?(?:in )?terapia con)\b/],
    ['uncertain', /\b(?:non|nega)\b/],
    ['inactive', /\b(?:sospend\w*|sospes[ao]|interromp\w*|interrott[ao]|stop|terminat[ao]|conclus[ao])\b/],
    ['transition', /\b(?:sostit\w*|switch|passa a|passare a|scalare|titolare)\b/],
] as const;

function* drugInstructions(sentence: string) {
    for (const part of sentence.split(/;|\.(?!\s*\d)/u)) {
        const actions = [...part.matchAll(DRUG_CONTEXT_REGEX)].filter(([, negative, verb], i) => !i || negative || verb);
        for (const [index, action] of actions.entries()) {
            const end = actions[index + 1]?.index;
            const start = index ? action.index : part.lastIndexOf(',', action.index) + 1;
            const state = classify<TherapySuggestionState>(part.slice(start, end), therapyRules, 'active');
            const phrase = part.slice(action.index + action[0].length, end).replace(/\b(?:ed?|ma|poi|quindi|invece)(?:\s+(?:poi|quindi|invece))?\s*$/iu, '');
            yield { phrase, state };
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
        for (const { phrase, state } of drugInstructions(sentence)) {
            for (const value of phrase.split(medicationSeparator)) {
                const mention = cleanDrugMention(value);
                const quantities = mention.match(DOSAGE_REGEX) ?? [];
                const drugQuery = cleanDrugMention(mention.replace(DOSAGE_REGEX, ' '));
                const ambiguous = quantities.length > 1 || /(?<![\p{L}\d])\d/u.test(drugQuery);
                const dosage = ambiguous ? undefined : quantities[0];
                const key = normalizeText(`${drugQuery}|${dosage || ''}|${state}|${sentence}`);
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

                if (ambiguous) { candidates.push(baseCandidate); continue; }
                const terms = buildDrugSearchTerms(baseCandidate).map(normalizeText);
                const scopedCatalog = terms.length === 0 ? drugCatalog : drugCatalog.filter(drug => {
                    const haystack = normalizeText([drug.name, drug.activePrinciple, drug.packaging, drug.aic, drug.atc].join(' '));
                    return terms.some(term => haystack.includes(term));
                });
                const match = selectTherapyCatalogMatch(baseCandidate, scopedCatalog);
                if (match) {
                    const { aic, name, activePrinciple, atc } = match;
                    candidates.push({ ...baseCandidate, activePrinciple, matchType: 'catalog', match: { aic, name, activePrinciple, atc } });
                } else candidates.push(baseCandidate);
            }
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
    const transcript = normalizeTranscript(input);
    const candidates = extractVisitMedicationCandidates(transcript);
    return [...new Set(candidates.filter(item => item.confidence !== 'low').flatMap(buildDrugSearchTerms))].slice(0, 12);
}

export function buildVisitTranscriptDraft(input: VisitTranscriptDraftInput): VisitTranscriptDraftResult {
    const transcript = normalizeTranscript(input);
    const sections = buildVisitDraftSections(transcript);
    const medications = extractVisitMedicationCandidates(transcript, input.drugCatalog);

    return {
        schemaVersion: VISIT_TRANSCRIPT_DRAFT_SCHEMA_VERSION,
        draftText: formatVisitDraftText(sections),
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
