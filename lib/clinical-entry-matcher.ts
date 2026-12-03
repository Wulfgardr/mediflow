import { clinicalWords, createDiagnosisLexiconIndex, type CatalogTerm, type ClinicalCategory, type ClinicalEntryIndex, type IndexedTerm } from './clinical-entry-index';

export { createClinicalEntryIndex } from './clinical-entry-index';
export type { ClinicalCatalogs, ClinicalCategory, ClinicalEntryIndex } from './clinical-entry-index';

export type TextSpan = Readonly<{ start: number; end: number }>;
type Mention = { span: TextSpan; context: 'mentioned' | 'negated' | 'suspected' };
export type ClinicalCandidate = CatalogTerm & {
    source: 'local-catalog';
    span: TextSpan;
    mentions: Mention[];
};
export type UnavailableScale = { category: 'scale'; label: string; reason: 'not-installed'; span: TextSpan };
type ClinicalMatches = { candidates: ClinicalCandidate[]; unavailableScales: UnavailableScale[] };
type Words = ReturnType<typeof clinicalWords>;

function matchAt(text: string, words: Words, start: number, index: ClinicalEntryIndex) {
    let current = index;
    let longest: { terms: readonly IndexedTerm[]; end: number } | undefined;
    for (let i = start; i < words.length; i++) {
        const token = words[i];
        const part = i === start ? token.word : token.continuation;
        if (part === null) break;
        const next = current.children.get(part);
        if (!next) break;
        current = next;
        if (!current.terms.size) continue;
        const terms = [...current.terms.values()].filter(term => term.category !== 'diagnosis' || token.word !== 'fa'
            || text.slice(token.start, token.end) === 'FA');
        if (terms.length) longest = { terms, end: i + 1 };
    }
    return longest;
}

const suspectedCue = /\b(?:non si esclude|non esclus[oa]|da escludere|sospett[oa]|possibile|probabile)\b/u;
const negatedCue = /\b(?:no|non|nega|negat[oa]|esclus[oa]|senza|assenza di)\b/u;
const contextBoundary = /[.,;:!?\n]|\b(?:ma|per[oò]|tuttavia)(?![\p{L}\p{M}\p{N}])/u;

function mentionContext(text: string, words: Words, start: number, span: TextSpan): Mention['context'] {
    if (/^\s*\?/u.test(text.slice(span.end)) || /(?:^|[;:.!\n])\s*\?\s*$/u.test(text.slice(0, span.start))) return 'suspected';
    let nextStart = span.start;
    const context: string[] = [];
    for (let i = start - 1; i >= Math.max(0, start - 3); i--) {
        const token = words[i];
        if (contextBoundary.test(text.slice(token.end, nextStart)) || contextBoundary.test(token.word)) break;
        context.unshift(token.word);
        nextStart = token.start;
    }
    const prefix = context.join(' ');
    if (suspectedCue.test(prefix)) return 'suspected';
    if (negatedCue.test(prefix)) return 'negated';
    return 'mentioned';
}

function evidenceContext(text: string, words: Words, quote: string, span: TextSpan): Mention['context'] {
    const evidence = quote.trim().toLowerCase();
    const phrase = evidence.replace(/[.!?;:]+$/u, '');
    if (!contextBoundary.test(phrase)) {
        if (evidence.endsWith('?') || phrase.search(suspectedCue) === 0) return 'suspected';
        if (phrase.search(negatedCue) === 0) return 'negated';
    }
    return mentionContext(text, words, words.findIndex(word => word.end > span.start), span);
}

function collector() {
    const candidates = new Map<string, ClinicalCandidate>();
    const missing = new Map<string, UnavailableScale>();
    function record(term: IndexedTerm, mention: Mention) {
        if (term.code === null) {
            if (!missing.has(term.label)) missing.set(term.label, {
                category: 'scale', label: term.label, span: mention.span, reason: 'not-installed',
            });
            return;
        }
        const key = JSON.stringify([term.category, term.catalogId]);
        const found = candidates.get(key);
        if (!found) candidates.set(key, { ...term, source: 'local-catalog', span: mention.span, mentions: [mention] });
        else if (!found.mentions.some(({ span }) => span.start === mention.span.start && span.end === mention.span.end)) {
            found.mentions.push(mention);
        }
    }
    return { record, result: (): ClinicalMatches => ({ candidates: [...candidates.values()], unavailableScales: [...missing.values()] }) };
}

function scanClinicalEntry(text: string, words: Words, index: ClinicalEntryIndex): ClinicalMatches {
    const matches = collector();
    for (let start = 0; start < words.length;) {
        const match = matchAt(text, words, start, index);
        if (!match) { start++; continue; }
        const span = { start: words[start].start, end: words[match.end - 1].end };
        const context = mentionContext(text, words, start, span);
        for (const term of match.terms) matches.record(term, { span, context });
        start = match.end;
    }
    return matches.result();
}

export function matchClinicalEntry(text: string, index: ClinicalEntryIndex): ClinicalMatches {
    return scanClinicalEntry(text, clinicalWords(text), index);
}

let diagnosisLexicon: ClinicalEntryIndex | undefined;

export function mentionsLexiconDiagnosis(text: string): boolean {
    diagnosisLexicon ??= createDiagnosisLexiconIndex();
    return matchClinicalEntry(text, diagnosisLexicon).candidates.length > 0;
}

export type ClinicalTermProposal = {
    category: ClinicalCategory;
    term: string;
    quote: string;
    span: TextSpan;
    code?: unknown;
};

export function resolveClinicalEntryProposals(text: string, proposals: readonly ClinicalTermProposal[], index: ClinicalEntryIndex): ClinicalMatches {
    const matches = collector();
    const words = clinicalWords(text);
    let observed: ClinicalCandidate[] | undefined;
    for (const { category, term, quote, span } of proposals) {
        if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0
            || span.end > text.length || span.end <= span.start || !quote.trim() || text.slice(span.start, span.end) !== quote) continue;
        const proposedWords = clinicalWords(term);
        const match = matchAt(term, proposedWords, 0, index);
        if (!match || match.end !== proposedWords.length) continue;
        for (const entry of match.terms) {
            if (entry.category !== category) continue;
            observed ??= scanClinicalEntry(text, words, index).candidates;
            const candidate = entry.code === null ? undefined : observed.find(
                item => item.category === category && item.catalogId === entry.catalogId);
            const mentions = candidate?.mentions.filter(mention => mention.span.start >= span.start && mention.span.end <= span.end);
            if (mentions?.length) {
                for (const mention of mentions) matches.record(entry, mention);
            } else {
                matches.record(entry, { span, context: evidenceContext(text, words, quote, span) });
            }
        }
    }
    return matches.result();
}
