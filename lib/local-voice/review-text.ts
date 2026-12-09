import { COMMON_ITALIAN_WORDS } from './clinical-vocabulary';

export type ReviewSuggestion = { start: number; end: number; original: string; replacement: string };

const LABEL = /^(Medico|Paziente):/gmu;
const SOAP_HEAD = 'S: Soggettivo\n';
const SOAP_TAIL = '\n\nO: Obiettivo\n\nA: Valutazione\n\nP: Piano\n';
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const folded = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const eligible = (key: string, known: ReadonlyMap<string, string> = new Map()) => /^\p{L}{5,40}$/u.test(key) && ![COMMON_ITALIAN_WORDS, known].some((set) => set.has(key));

const last = (values: readonly number[]) => values.reduce((_, value) => value);
const distance = (left: string, right: string) => last([...left].reduce((row, letter, i) => row.slice(1).reduce(({ next, diagonal }, above, j) => ({
    next: [...next, Math.min(above + 1, last(next) + 1, diagonal + Number(letter !== right.charAt(j)))], diagonal: above,
}), { next: [i + 1], diagonal: i }).next, Array.from({ length: right.length + 1 }, (_, index) => index)));

export function drugSuggestions(text: string, names: readonly (string | null)[], engine: readonly ReviewSuggestion[] = []): ReviewSuggestion[] {
    const vocabulary = new Map([...names.join(' ').matchAll(WORD)].map(([word]) => word).filter((word) => eligible(folded(word)))
        .map((word): [string, string] => [folded(word), word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()]).reverse());
    const entries = [...vocabulary];
    return [...engine, ...[...text.matchAll(WORD)].map(({ 0: original, index: start }) => ({ original, start, end: start + original.length, key: folded(original) }))
        .filter(({ key, start, end }) => eligible(key, vocabulary) && !engine.some((own) => Math.max(own.start, start) < Math.min(own.end, end))).flatMap(({ original, start, end, key }) => {
            const found = entries.filter(([candidate]) => candidate.startsWith(key.slice(0, 2)))
                .map(([candidate, replacement]) => ({ replacement, edits: distance(key, candidate), limit: 1 + Number(Math.min(key.length, candidate.length) >= 7) }))
                .filter((item) => item.edits <= item.limit).sort((a, b) => a.edits - b.edits);
            return found.slice(0, 1).filter((best) => best.edits !== found[1]?.edits).map((best) => ({ start, end, original, replacement: best.replacement }));
        })].map((item) => ({ ...item }));
}

export const soapStructured = (text: string) => text.startsWith(SOAP_HEAD);

export function soapSections(text: string, suggestions: readonly ReviewSuggestion[]): { text: string; suggestions: ReviewSuggestion[] } {
    return { text: SOAP_HEAD + text + SOAP_TAIL, suggestions: suggestions.map((item) => ({ ...item, start: item.start + SOAP_HEAD.length, end: item.end + SOAP_HEAD.length })) };
}

/** Swaps the speaker labels at line starts and moves every suggestion with the text it points to. */
export function swapSpeakers(text: string, suggestions: readonly ReviewSuggestion[]): { text: string; suggestions: ReviewSuggestion[] } {
    const shifts: Array<{ at: number; delta: number }> = [];
    const swapped = text.replace(LABEL, (label: string, speaker: string, offset: number) => {
        const next = speaker === 'Medico' ? 'Paziente:' : 'Medico:';
        shifts.push({ at: offset, delta: next.length - label.length });
        return next;
    });
    const moved = (position: number) => position + shifts.filter((shift) => shift.at < position).reduce((total, shift) => total + shift.delta, 0);
    return { text: swapped, suggestions: suggestions.map((item) => ({ ...item, start: moved(item.start), end: moved(item.end) })) };
}

/** After a free edit, keeps the suggestions outside the changed span, moved by the length difference. */
export function rebaseSuggestions(before: string, after: string, suggestions: readonly ReviewSuggestion[]): ReviewSuggestion[] {
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < before.length - prefix && suffix < after.length - prefix
        && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
    const changedEnd = before.length - suffix;
    const delta = after.length - before.length;
    return suggestions.flatMap((item) => item.end <= prefix ? [item]
        : item.start >= changedEnd ? [{ ...item, start: item.start + delta, end: item.end + delta }]
            : []).filter((item) => after.slice(item.start, item.end) === item.original);
}

/** Replaces one occurrence, only if the text still holds the original word there. */
export function applySuggestion(text: string, suggestions: readonly ReviewSuggestion[], index: number): { text: string; suggestions: ReviewSuggestion[] } | null {
    const chosen = suggestions[index];
    if (!chosen || text.slice(chosen.start, chosen.end) !== chosen.original) return null;
    const next = text.slice(0, chosen.start) + chosen.replacement + text.slice(chosen.end);
    return { text: next, suggestions: rebaseSuggestions(text, next, suggestions.filter((_, position) => position !== index)) };
}
