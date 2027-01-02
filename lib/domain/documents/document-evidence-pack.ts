import type { DocumentDiagnosisSuggestion, DocumentQualityLevel } from '../../db';
import type { DocumentIntelligenceNegativeReason } from './document-intelligence-case-pack';
import { normalizeDocumentInput } from './document-input-normalization';
import { splitDocumentIntoLines } from './document-excerpt';

export const DOCUMENT_EVIDENCE_PACK_SCHEMA_VERSION = 'mediflow.document_evidence_pack.v2';

export type DocumentEvidenceKind =
    | 'problem'
    | 'medication'
    | 'followup'
    | 'care_setting'
    | 'functional_status';

export type DocumentEvidenceTemporality = 'current' | 'historical' | 'planned' | 'unknown';

export type DocumentEvidenceStatus = 'active' | 'suspended' | 'resolved' | 'planned' | 'unknown';

export type DocumentEvidenceOrigin = 'documented' | 'inferred';

export type DocumentEvidenceSuppressedReason = DocumentIntelligenceNegativeReason;

export type DocumentEvidenceSourceFreshness = 'recent' | 'stale' | 'undated';

export interface DocumentEvidenceSuppressedCandidate {
    id: string;
    label: string;
    excerpt: string;
    reason: DocumentEvidenceSuppressedReason;
    sourceId: string;
}

export interface DocumentEvidenceSourceGovernance {
    sourcePriority: number;
    freshness: DocumentEvidenceSourceFreshness;
    suppressedCandidates: DocumentEvidenceSuppressedCandidate[];
}

export interface DocumentEvidenceFact {
    id: string;
    kind: DocumentEvidenceKind;
    label: string;
    excerpt: string;
    sourceId: string;
    temporality: DocumentEvidenceTemporality;
    status: DocumentEvidenceStatus;
    origin: DocumentEvidenceOrigin;
    code?: string;
    system?: DocumentDiagnosisSuggestion['system'];
    dosage?: string;
}

export interface DocumentEvidencePack {
    schemaVersion: typeof DOCUMENT_EVIDENCE_PACK_SCHEMA_VERSION;
    source: {
        documentInsightId: string;
        fileName: string;
        documentDate: string;
        qualityLevel?: DocumentQualityLevel;
    };
    facts: DocumentEvidenceFact[];
    sourceGovernance?: DocumentEvidenceSourceGovernance;
}

export interface BuildDocumentEvidencePackInput {
    documentInsightId: string;
    fileName: string;
    documentDate: string;
    qualityLevel?: DocumentQualityLevel;
    summary: string;
    rawMarkdown: string;
    diagnoses: DocumentDiagnosisSuggestion[];
    medications: string[];
}

const MAX_LABEL_CHARS = 160;
const MAX_EXCERPT_CHARS = 220;
const MAX_SUPPRESSED_CANDIDATES = 8;
const DOCUMENT_FACT_SENTENCE_SPLIT_REGEX = /(?<=[.;!?])\s+(?=[A-ZÀ-ÖØ-Þ0-9])/u;

const STATUS_LABELS: Record<DocumentEvidenceStatus, string> = {
    active: '',
    suspended: 'sospeso',
    resolved: 'risolto',
    planned: 'pianificato',
    unknown: 'da chiarire',
};

const TEMPORALITY_LABELS: Record<DocumentEvidenceTemporality, string> = {
    current: '',
    historical: 'storico',
    planned: 'programmato',
    unknown: 'non definito',
};

const QUALITY_SOURCE_PRIORITIES: Partial<Record<DocumentQualityLevel, number>> = { green: 80, yellow: 55, red: 25 };
const SUPPRESSED_TOKEN_STOPWORDS = new Set('alla allo con del della delle dello degli dei di il la le lo nel nella nelle per pregressa pregresso'.split(' '));
const SUPPRESSED_REASON_PATTERNS: Array<[DocumentEvidenceSuppressedReason, RegExp]> = [
    ['administrative_noise', /\b(prenotazion\w*|impegnativ\w*|certificat\w*|ticket|consenso|privacy|accettazione|codice fiscale|documento di identita)\b/],
    ['family_history', /\b(familiarit\w*|anamnesi familiar\w*|madre|padre|fratell\w*|sorell\w*|familiare)\b/],
    ['negated', /\b(nessun\w*|nega\w*|negat\w*|assenza di|assente|non evidenza|non segni|esclud\w*|negativo per)\b/],
    ['uncertain', /\b(sospett\w*|probabil\w*|possibil\w*|da escludere|da valutare|quesito diagnostico|compatibil\w*)\b/],
    ['historical_only', /\b(pregress\w*|anamnesi remota|storic\w*|precedent\w*|remot\w*)\b/],
];
const SUPPRESSED_LABEL_STRIPPERS: Partial<Record<DocumentEvidenceSuppressedReason, RegExp>> = {
    family_history: /^.*?\b(?:familiarit[aà]|anamnesi familiare)\b\s*[:\-]?\s*/i,
    historical_only: /^.*?\b(?:anamnesi remota|storia remota)\b\s*[:\-]?\s*/i,
    negated: /^\s*(?:non evidenza di|assenza di|assente|nessun\w*|nega\w*|negat\w*|esclude\w*|negativo per)\s+/i,
    uncertain: /^\s*(?:sospett\w* di|probabil\w*|possibil\w*|da escludere|da valutare|quesito diagnostico)\s*[:\-]?\s*/i,
};

export function compactText(value: string | null | undefined, maxChars = 220): string {
    const normalized = (value ?? '').replace(/\s+/g, ' ').trim();
    return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}...`;
}

export function truncateWithin(value: string | null | undefined, maxChars: number): string {
    if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
    const normalized = (value ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxChars) return normalized;
    return maxChars <= 3 ? normalized.slice(0, maxChars) : `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

export const labelled = (before: string, value: string | null | undefined, after = '') => (value ? `${before}${value}${after}` : '');

export function joinWithin(parts: readonly string[], maxChars: number): string {
    return parts.reduce((text, part) => {
        const next = labelled('', text, ' | ') + part;
        return next.length <= maxChars ? next : text;
    }, '');
}

function matchRule<T, F>(rules: ReadonlyArray<readonly [T, RegExp]>, value: string, fallback: F): T | F {
    const normalized = normalizeComparableText(value);
    return (rules.find(([, pattern]) => pattern.test(normalized)) ?? [fallback])[0];
}

export function normalizeComparableText(value: string): string {
    return value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function significantTokens(value: string): string[] {
    return Array.from(new Set(normalizeComparableText(value)
        .split(/\s+/)
        .filter((token) => token.length >= 4 && !SUPPRESSED_TOKEN_STOPWORDS.has(token))));
}

function splitDocumentLines(value: string): string[] {
    return splitDocumentIntoLines(normalizeDocumentInput(value).normalizedText)
        .flatMap((line) => line.split(DOCUMENT_FACT_SENTENCE_SPLIT_REGEX))
        .map((line) => compactText(line, MAX_EXCERPT_CHARS))
        .filter((line) => line.length >= 8);
}

function isGenericHeading(line: string): boolean {
    const normalized = normalizeComparableText(line);
    return normalized.split(/\s+/).length <= 5 && /\b(diagnosi|terapia|indicazioni|documento|referto|conclusioni)\b/.test(normalized);
}

const TEMPORALITY_RULES: ReadonlyArray<readonly [DocumentEvidenceTemporality, RegExp]> = [
    ['unknown', /^$/],
    ['historical', /\b(pregress\w*|anamnesi remota|storic\w*|esiti di|precedent\w*|gia noto)\b/],
    ['planned', /\b(follow up|followup|controll\w*|rivalut\w*|programma\w*|indicazioni|da ripetere|da effettuare|fkt|riabilit\w*)\b/],
];
const STATUS_RULES: ReadonlyArray<readonly [DocumentEvidenceStatus, RegExp]> = [
    ['unknown', /^$/],
    ['suspended', /\b(sospes\w*|sospend\w*|interrott\w*|stop|suspend\w*)\b/],
    ['resolved', /\b(risolt\w*|guarit\w*|negat\w*|remissione)\b/],
    ['planned', /\b(controll\w*|rivalut\w*|programma\w*|da effettuare|proseguire|fkt|riabilit\w*)\b/],
];

const inferTemporality = (value: string): DocumentEvidenceTemporality => matchRule(TEMPORALITY_RULES, value, 'current');
const inferStatus = (value: string, kind: DocumentEvidenceKind): DocumentEvidenceStatus => (kind === 'followup'
    ? matchRule(STATUS_RULES.slice(1), value, 'planned') : matchRule(STATUS_RULES, value, 'active'));

function buildSuppressedCandidateLabel(line: string, reason: DocumentEvidenceSuppressedReason): string {
    const base = compactText(line, MAX_LABEL_CHARS);
    return compactText(base.replace(SUPPRESSED_LABEL_STRIPPERS[reason] ?? '', '').trim() || base, MAX_LABEL_CHARS);
}

function extractSuppressedCandidates(input: BuildDocumentEvidencePackInput): DocumentEvidenceSuppressedCandidate[] {
    const candidates = splitDocumentLines(input.rawMarkdown).flatMap((line) => {
        const reason = matchRule(SUPPRESSED_REASON_PATTERNS, line, null);
        if (!reason) return [];
        const label = buildSuppressedCandidateLabel(line, reason);
        return significantTokens(label).length <= 2 && /[:\-]\s*$/.test(label) ? [] : [{ label, excerpt: compactText(line, MAX_EXCERPT_CHARS), reason, sourceId: input.documentInsightId }];
    });
    return uniqueBy(candidates, ({ reason, label }) => `${reason}:${normalizeComparableText(label)}`).slice(0, MAX_SUPPRESSED_CANDIDATES)
        .map((candidate, index) => ({ id: `suppressed:${candidate.reason}:${index + 1}`, ...candidate }));
}

function isSuppressedFactCandidate(
    value: string,
    suppressedCandidates: DocumentEvidenceSuppressedCandidate[],
): boolean {
    const factTokens = significantTokens(value), normalizedFact = normalizeComparableText(value);
    return factTokens.length > 0 && suppressedCandidates.some(({ label }) => {
        const normalizedCandidate = normalizeComparableText(label), candidateTokens = significantTokens(label);
        return normalizedCandidate && (normalizedCandidate.includes(normalizedFact) || normalizedFact.includes(normalizedCandidate)
            || factTokens.filter((token) => candidateTokens.includes(token)).length >= Math.min(2, factTokens.length));
    });
}

function hasDatedSource(documentDate: string): boolean {
    return Number.isFinite(new Date(documentDate).getTime());
}

function inferSourceFreshness(
    input: BuildDocumentEvidencePackInput,
    facts: DocumentEvidenceFact[],
): DocumentEvidenceSourceFreshness {
    if (!hasDatedSource(input.documentDate)) return 'undated';
    const background = /\b(anamnesi remota|pregress\w*|storic\w*|prenotazion\w*|impegnativ\w*|certificat\w*)\b/.test(normalizeComparableText(`${input.summary} ${input.rawMarkdown}`));
    return background && !facts.some((fact) => ['current', 'planned'].includes(fact.temporality)) ? 'stale' : 'recent';
}

function clampSourcePriority(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value)));
}

function buildSourceGovernance(
    input: BuildDocumentEvidencePackInput,
    facts: DocumentEvidenceFact[],
    suppressedCandidates: DocumentEvidenceSuppressedCandidate[],
): DocumentEvidenceSourceGovernance {
    const basePriority = QUALITY_SOURCE_PRIORITIES[input.qualityLevel || 'yellow'] ?? 45;
    const factBonus = Math.min(12, facts.length * 2);
    const sourceBonus = hasDatedSource(input.documentDate) ? 6 : -6;
    const suppressionPenalty = Math.min(10, suppressedCandidates.length * 2);

    return {
        sourcePriority: clampSourcePriority(basePriority + factBonus + sourceBonus - suppressionPenalty),
        freshness: inferSourceFreshness(input, facts),
        suppressedCandidates,
    };
}

function extractDosage(value: string): string | undefined {
    const match = value.match(/\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|g|ml|ui|u|cp|cps|compress(?:a|e)|caps(?:ule)?|gtt)\b(?:\s*[^\n,;]*)?/i);
    return match ? compactText(match[0], 80) : undefined;
}

function buildDiagnosisFact(
    diagnosis: DocumentDiagnosisSuggestion,
    input: BuildDocumentEvidencePackInput,
    index: number,
    suppressedCandidates: DocumentEvidenceSuppressedCandidate[],
): DocumentEvidenceFact | null {
    const label = compactText(diagnosis.description, MAX_LABEL_CHARS);
    if (!label) return null;

    const excerpt = compactText(diagnosis.evidence || diagnosis.description, MAX_EXCERPT_CHARS);
    const probe = excerpt || label;
    if (isSuppressedFactCandidate(`${label} ${excerpt}`, suppressedCandidates)) return null;

    return {
        id: `problem:${diagnosis.system}:${diagnosis.code}:${index + 1}`,
        kind: 'problem',
        label,
        excerpt,
        sourceId: input.documentInsightId,
        temporality: inferTemporality(probe),
        status: inferStatus(probe, 'problem'),
        origin: diagnosis.evidence ? 'documented' : 'inferred',
        code: diagnosis.code,
        system: diagnosis.system,
    };
}

function buildMedicationFact(
    medication: string,
    input: BuildDocumentEvidencePackInput,
    index: number,
): DocumentEvidenceFact | null {
    const label = compactText(medication, MAX_LABEL_CHARS);
    if (!label) return null;

    return {
        id: `medication:${index + 1}:${normalizeComparableText(label).slice(0, 32) || 'item'}`,
        kind: 'medication',
        label,
        excerpt: compactText(medication, MAX_EXCERPT_CHARS),
        sourceId: input.documentInsightId,
        temporality: inferTemporality(medication),
        status: inferStatus(medication, 'medication'),
        origin: 'documented',
        dosage: extractDosage(medication),
    };
}

export function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
    const seen = new Set<string>();
    return items.filter((item) => seen.size < seen.add(keyOf(item)).size);
}

const HEURISTIC_KINDS: ReadonlyArray<readonly [Extract<DocumentEvidenceKind, 'followup' | 'care_setting' | 'functional_status'>, RegExp]> = [
    ['followup', /\b(follow[- ]?up|controll\w*|rivalut\w*|da ripetere|da effettuare|programma\w*|visita\w*|fkt|riabilit\w*)\b/i],
    ['care_setting', /\b(adi|domiciliar\w*|caregiver|rsa|assistenza|setting assistenziale|territorio)\b/i],
    ['functional_status', /\b(deambul\w*|cammino|cadut\w*|carrozz\w*|deambulatore|ausilio|barthel|tinetti|mobilit\w*|riabilit\w*)\b/i],
];

type HeuristicLine = Pick<DocumentEvidenceFact, 'origin'> & { line: string; suffix: string };

function heuristicFacts(input: BuildDocumentEvidencePackInput): DocumentEvidenceFact[] {
    const lines = uniqueBy(splitDocumentLines(input.rawMarkdown).filter((line) => !isGenericHeading(line)), normalizeComparableText);
    const summary: HeuristicLine = { line: input.summary, suffix: 'summary', origin: 'inferred' };
    return HEURISTIC_KINDS.flatMap(([kind, pattern]) => {
        const documented = lines.filter((line) => pattern.test(line)
            && (kind !== 'followup' || !extractDosage(line) || /\b(controll\w*|visita\w*|fkt|riabilit\w*)\b/i.test(line))).slice(0, 2)
            .map((line, index): HeuristicLine => ({ line, suffix: String(index + 1), origin: 'documented' }));
        const inferred = [summary].filter(({ line }) => !documented.length && pattern.test(line));
        return [...documented, ...inferred].map(({ line, suffix, origin }): DocumentEvidenceFact => ({
            id: `${kind}:${suffix}`,
            kind,
            label: compactText(line, MAX_LABEL_CHARS),
            excerpt: compactText(line, MAX_EXCERPT_CHARS),
            sourceId: input.documentInsightId,
            temporality: inferTemporality(line),
            status: inferStatus(line, kind),
            origin,
        }));
    });
}

export function buildDocumentEvidencePack(input: BuildDocumentEvidencePackInput): DocumentEvidencePack {
    const suppressedCandidates = extractSuppressedCandidates(input);
    const diagnosisFacts = input.diagnoses
        .map((diagnosis, index) => buildDiagnosisFact(diagnosis, input, index, suppressedCandidates))
        .filter((fact): fact is DocumentEvidenceFact => Boolean(fact));
    const medicationFacts = input.medications
        .map((medication, index) => buildMedicationFact(medication, input, index))
        .filter((fact): fact is DocumentEvidenceFact => Boolean(fact));
    const facts = [...diagnosisFacts, ...medicationFacts, ...heuristicFacts(input)];

    return {
        schemaVersion: DOCUMENT_EVIDENCE_PACK_SCHEMA_VERSION,
        source: {
            documentInsightId: input.documentInsightId,
            fileName: input.fileName,
            documentDate: input.documentDate,
            qualityLevel: input.qualityLevel,
        },
        facts,
        sourceGovernance: buildSourceGovernance(input, facts, suppressedCandidates),
    };
}

function renderFact(fact: DocumentEvidenceFact): string {
    const prefix = fact.code && fact.system ? `${fact.system} ${fact.code}: ` : '';
    const tags = [TEMPORALITY_LABELS[fact.temporality], STATUS_LABELS[fact.status], { documented: '', inferred: 'inferito' }[fact.origin]].filter(Boolean);
    return `${prefix}${fact.label}${labelled(' [', tags.join(', '), ']')}`;
}

const KIND_TITLES: ReadonlyArray<readonly [DocumentEvidenceKind, string]> = [
    ['problem', 'Problemi documentati'], ['followup', 'Follow-up documentato'], ['functional_status', 'Stato funzionale'],
    ['care_setting', 'Setting assistenziale'], ['medication', 'Terapie documentate'],
];

export function renderDocumentEvidencePackLines(pack: DocumentEvidencePack): string[] {
    return KIND_TITLES.map(([kind, title]) => labelled(`${title}: `, pack.facts.filter((fact) => fact.kind === kind).slice(0, 3).map(renderFact).join('; '))).filter(Boolean);
}

export function renderDocumentEvidencePackContext(pack: DocumentEvidencePack, maxChars = 600): string {
    const [first = '', ...rest] = renderDocumentEvidencePackLines(pack);
    return first.length > maxChars ? truncateWithin(first, maxChars) : joinWithin([first, ...rest], maxChars);
}
