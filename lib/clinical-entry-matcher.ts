import { clinicalWords, type CatalogTerm, type ClinicalCategory, type ClinicalEntryIndex, type IndexedTerm } from './clinical-entry-index';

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
        if (i > start && /[.!?;:\n]/u.test(text.slice(words[i - 1].end, token.start))) break;
        const next = current.children.get(token.word);
        if (!next) break;
        current = next;
        if (!current.terms.size) continue;
        const terms = [...current.terms.values()].filter(term => term.category !== 'diagnosis' || token.word !== 'fa'
            || text.slice(token.start, token.end) === 'FA');
        if (terms.length) longest = { terms, end: i + 1 };
    }
    return longest;
}

function mentionContext(text: string, words: Words, start: number, span: TextSpan): Mention['context'] {
    if (/^\s*\?/u.test(text.slice(span.end)) || /(?:^|[;:.!\n])\s*\?\s*$/u.test(text.slice(0, span.start))) return 'suspected';
    let nextStart = span.start;
    const context: string[] = [];
    for (let i = start - 1; i >= Math.max(0, start - 3); i--) {
        const token = words[i];
        if (/[.,;:!?\n]/u.test(text.slice(token.end, nextStart)) || /^(ma|pero|tuttavia)$/u.test(token.word)) break;
        context.unshift(token.word);
        nextStart = token.start;
    }
    const prefix = context.join(' ');
    if (/\b(?:non si esclude|non esclus[oa]|da escludere|sospett[oa]|possibile|probabile)\b/u.test(prefix)) return 'suspected';
    if (/\b(?:no|non|nega|negat[oa]|esclus[oa]|senza|assenza di)\b/u.test(prefix)) return 'negated';
    return 'mentioned';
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

export function matchClinicalEntry(text: string, index: ClinicalEntryIndex): ClinicalMatches {
    const words = clinicalWords(text);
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
    for (const { category, term, quote, span } of proposals) {
        if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0
            || span.end > text.length || span.end <= span.start || !quote.trim() || text.slice(span.start, span.end) !== quote) continue;
        const proposedWords = clinicalWords(term);
        const match = matchAt(term, proposedWords, 0, index);
        if (!match || match.end !== proposedWords.length) continue;
        const start = words.findIndex(word => word.end > span.start);
        const context = mentionContext(text, words, start, span);
        for (const entry of match.terms) {
            if (entry.category === category) matches.record(entry, { span, context });
        }
    }
    return matches.result();
}
