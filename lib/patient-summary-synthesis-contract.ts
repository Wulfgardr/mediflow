import type { SummaryContext, SummaryContextLine } from './patient-summary-context';
import {
    PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS, PATIENT_SUMMARY_SYNTHESIS_MAX_CITATIONS as MAX_CITATIONS, PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCE_CHARS,
    PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES, type PatientSummarySynthesisAbstention,
} from './patient-summary-synthesis-schema';

export {
    PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS, PATIENT_SUMMARY_SYNTHESIS_JSON_SCHEMA, PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCE_CHARS,
    PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES, type PatientSummarySynthesisAbstention,
} from './patient-summary-synthesis-schema';

export const PATIENT_SUMMARY_SYNTHESIS_REQUEST_SCHEMA = 'mediflow.patient-summary.synthesis.request.v1' as const;
export const PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA = 'mediflow.patient-summary.synthesis.response.v1' as const;

export const PATIENT_SUMMARY_SYNTHESIS_MOMENTS = Object.freeze(['chart_opening'] as const);
export type PatientSummarySynthesisMoment = (typeof PATIENT_SUMMARY_SYNTHESIS_MOMENTS)[number];

export const PATIENT_SUMMARY_SYNTHESIS_LANGUAGES = Object.freeze(['it'] as const);
export type PatientSummarySynthesisLanguage = (typeof PATIENT_SUMMARY_SYNTHESIS_LANGUAGES)[number];


export const PATIENT_SUMMARY_SYNTHESIS_DEFAULT_LIMITS = Object.freeze({ maxSentences: 8, maxSentenceChars: 280 });
export const PATIENT_SUMMARY_SYNTHESIS_MAX_LINES = 400;
export const PATIENT_SUMMARY_SYNTHESIS_MAX_REQUEST_CHARS = 60_000;

export type PatientSummarySynthesisLimits = Readonly<{ maxSentences: number; maxSentenceChars: number }>;

export type PatientSummarySynthesisLine = Readonly<{
    number: number;
    parent: number | null;
    section: SummaryContextLine['section'];
    kind: SummaryContextLine['kind'];
    text: string;
    date: string | null;
    sources: readonly string[];
}>;

export type PatientSummarySynthesisRequest = Readonly<{
    schemaVersion: typeof PATIENT_SUMMARY_SYNTHESIS_REQUEST_SCHEMA;
    sourceSignature: string;
    moment: PatientSummarySynthesisMoment;
    language: PatientSummarySynthesisLanguage;
    limits: PatientSummarySynthesisLimits;
    lines: readonly PatientSummarySynthesisLine[];
}>;

export type PatientSummarySynthesisSentence = Readonly<{ text: string; lines: readonly number[] }>;

export type PatientSummarySynthesisResponse = Readonly<{
    schemaVersion: typeof PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA;
    abstention: PatientSummarySynthesisAbstention;
    sentences: readonly PatientSummarySynthesisSentence[];
    declaredMissing: readonly number[];
}>;

export type PatientSummarySynthesisRequestOutcome =
    | Readonly<{ kind: 'request'; request: PatientSummarySynthesisRequest }>
    | Readonly<{ kind: 'abstained'; reason: 'no_lines' | 'too_large' | 'limits_invalid' }>;

const SIGNATURE = /^[a-f0-9]{64}$/u;
const STEP_ID = /passo v1:[a-f0-9]{64}:(\d+):(\d+)(?::ocr:[a-f0-9]{64})?/gu;

export function synthesisDocumentSources(line: Pick<PatientSummarySynthesisLine, 'sources'>): string[] {
    return line.sources.filter(source => source.startsWith('documento'))
        .map(source => source.replace(/ \([^()]*\)(?=,|$)/u, '').replace(STEP_ID, 'passo $1.$2'));
}

function validLimits(limits: PatientSummarySynthesisLimits): boolean {
    return Number.isSafeInteger(limits.maxSentences) && limits.maxSentences >= 1 && limits.maxSentences <= PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES
        && Number.isSafeInteger(limits.maxSentenceChars) && limits.maxSentenceChars >= 40
        && limits.maxSentenceChars <= PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCE_CHARS;
}

export function buildPatientSummarySynthesisRequest(context: SummaryContext, options: Readonly<{
    sourceSignature: string;
    moment: PatientSummarySynthesisMoment;
    language?: PatientSummarySynthesisLanguage;
    limits?: PatientSummarySynthesisLimits;
}>): PatientSummarySynthesisRequestOutcome {
    if (!SIGNATURE.test(options.sourceSignature)) throw new Error('Firma delle fonti non valida.');
    const limits = options.limits ?? PATIENT_SUMMARY_SYNTHESIS_DEFAULT_LIMITS;
    if (!validLimits(limits)) return { kind: 'abstained', reason: 'limits_invalid' };
    if (!context.lines.length) return { kind: 'abstained', reason: 'no_lines' };
    if (context.lines.length > PATIENT_SUMMARY_SYNTHESIS_MAX_LINES
        || context.lines.reduce((total, line) => total + line.text.length + line.sources.join('').length + 16, 0) > PATIENT_SUMMARY_SYNTHESIS_MAX_REQUEST_CHARS) {
        return { kind: 'abstained', reason: 'too_large' };
    }
    return {
        kind: 'request',
        request: Object.freeze({
            schemaVersion: PATIENT_SUMMARY_SYNTHESIS_REQUEST_SCHEMA,
            sourceSignature: options.sourceSignature,
            moment: options.moment,
            language: options.language ?? 'it',
            limits: Object.freeze({ ...limits }),
            lines: Object.freeze(context.lines.map(line => Object.freeze({
                number: line.number, parent: line.parent, section: line.section, kind: line.kind,
                text: line.text.replace(/\s+/gu, ' ').trim(), date: line.date ? line.date.slice(0, 10) : null,
                sources: Object.freeze([...line.sources]),
            }))),
        }),
    };
}

export type PatientSummarySynthesisParseError =
    | 'not_json' | 'not_object' | 'unexpected_fields' | 'abstention_invalid' | 'sentences_invalid' | 'sentence_invalid'
    | 'declared_missing_invalid' | 'abstention_with_sentences';

export type PatientSummarySynthesisParseResult =
    | Readonly<{ ok: true; response: PatientSummarySynthesisResponse }>
    | Readonly<{ ok: false; error: PatientSummarySynthesisParseError }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
    const actual = Object.keys(value).sort();
    return actual.length === keys.length && [...keys].sort().every((key, index) => key === actual[index]);
};

const readLineNumbers = (value: unknown): number[] | null =>
    Array.isArray(value) && value.length <= MAX_CITATIONS && value.every(item => Number.isSafeInteger(item) && (item as number) >= 1)
        ? [...new Set(value as number[])] : null;

function readSentence(value: unknown): PatientSummarySynthesisSentence | null {
    if (!isRecord(value) || !exactKeys(value, ['text', 'lines'])) return null;
    if (typeof value.text !== 'string' || value.text.length > PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCE_CHARS * 2) return null;
    const lines = readLineNumbers(value.lines);
    if (!lines) return null;
    return Object.freeze({ text: value.text.replace(/\s+/gu, ' ').trim(), lines: Object.freeze(lines) });
}

export function parsePatientSummarySynthesisResponse(content: unknown): PatientSummarySynthesisParseResult {
    let value: unknown = content;
    if (typeof content === 'string') {
        try { value = JSON.parse(content); } catch { return { ok: false, error: 'not_json' }; }
    }
    if (!isRecord(value)) return { ok: false, error: 'not_object' };
    if (!exactKeys(value, ['abstention', 'sentences', 'declaredMissing'])) return { ok: false, error: 'unexpected_fields' };
    const abstention = value.abstention;
    if (typeof abstention !== 'string' || !(PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS as readonly string[]).includes(abstention)) {
        return { ok: false, error: 'abstention_invalid' };
    }
    if (!Array.isArray(value.sentences) || value.sentences.length > PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES) return { ok: false, error: 'sentences_invalid' };
    const declaredMissing = readLineNumbers(value.declaredMissing);
    if (!declaredMissing) return { ok: false, error: 'declared_missing_invalid' };
    if (abstention !== 'none' && value.sentences.length) return { ok: false, error: 'abstention_with_sentences' };
    const sentences: PatientSummarySynthesisSentence[] = [];
    for (const raw of value.sentences) {
        const sentence = readSentence(raw);
        if (!sentence) return { ok: false, error: 'sentence_invalid' };
        sentences.push(sentence);
    }
    return {
        ok: true,
        response: Object.freeze({
            schemaVersion: PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA,
            abstention: abstention as PatientSummarySynthesisAbstention,
            sentences: Object.freeze(sentences),
            declaredMissing: Object.freeze(declaredMissing),
        }),
    };
}
