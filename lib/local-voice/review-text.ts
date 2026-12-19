import { proposeSpokenIdentityFields, sameIdentityValue } from '../domain/documents/dossier-identity';
import { effectiveBirthDatePrecision, patientDisplayName, type PatientIdentityInput } from '../patient-identity';
import { COMMON_ITALIAN_WORDS } from './clinical-vocabulary';

export type VoicePatient = PatientIdentityInput & { firstName: string; lastName: string };

export function voiceIdentityConflict(text: string, patient: VoicePatient) {
    const birthDate = effectiveBirthDatePrecision(patient) === 'exact' && patient.birthDate
        ? new Date(patient.birthDate).toJSON()?.slice(0, 10) : undefined;
    const chart = { firstName: patient.firstName, lastName: patient.lastName, birthDate, taxCode: null };
    const difference = proposeSpokenIdentityFields(text, null).find(({ field, value }) => {
        const recorded = chart[field];
        return recorded && !sameIdentityValue(recorded, value);
    });
    if (!difference) return null;
    return { phrase: difference.excerpt, patient: [patientDisplayName(patient), birthDate?.split('-').reverse().join('/')].filter(Boolean).join(' · ') };
}

export type ReviewSuggestion = { start: number; end: number; original: string; replacement: string };

const LABEL = /^(Medico|Paziente):/gmu;
const SOAP_HEAD = 'S: Soggettivo\n';
const SOAP_TAIL = '\n\nO: Obiettivo\n\nA: Valutazione\n\nP: Piano\n';
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const folded = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const eligible = (key: string, known: ReadonlyMap<string, string> = new Map()) => /^\p{L}{5,40}$/u.test(key) && ![COMMON_ITALIAN_WORDS, known].some((set) => set.has(key));

function distance(left: string, right: string) {
    const row = Array.from({ length: right.length + 1 }, (_, index) => index);
    let count = 0;
    for (const letter of left) {
        let diagonal = count;
        row[0] = ++count;
        for (let j = 1; j <= right.length; j++) {
            const above = row[j]!;
            row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + Number(letter !== right.charAt(j - 1)));
            diagonal = above;
        }
    }
    return row[right.length]!;
}

export function drugSuggestions(text: string, names: readonly (string | null)[], engine: readonly ReviewSuggestion[] = []): ReviewSuggestion[] {
    const vocabulary = new Map<string, string>();
    for (const [word] of names.join(' ').matchAll(WORD)) {
        const key = folded(word);
        if (eligible(key, vocabulary)) vocabulary.set(key, word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
    }
    const groups = Map.groupBy(vocabulary.keys(), word => word.slice(0, 2));
    const matches = new Map<string, string[]>();
    function closest(key: string) {
        const length = [...key].length;
        const found = (groups.get(key.slice(0, 2)) ?? [])
            .filter(word => Math.abs(word.length - length) <= 2)
            .map(word => ({ word, edits: distance(key, word) }))
            .filter(({ word, edits }) => edits <= 1 + Number(Math.min(key.length, word.length) >= 7)).sort((a, b) => a.edits - b.edits);
        const result = found.slice(0, 1).filter(best => best.edits !== found[1]?.edits).map(best => vocabulary.get(best.word)!);
        matches.set(key, result);
        return result;
    }
    const result = engine.map(item => ({ ...item }));
    const words = [...text.matchAll(WORD)].map(({ 0: original, index: start }) => ({ original, start, end: start + original.length, key: folded(original) }));
    for (let i = 0; i < words.length; i++) {
        const { start, end, key } = words[i]!;
        if (key.length < 3 || vocabulary.has(key)) continue;
        const next = words[i + 1];
        const joined = next && next.key.length >= 3 && key.length + next.key.length >= 7
            && !vocabulary.has(next.key) && /^(?:,? +|-)$/u.test(text.slice(end, next.start))
            ? vocabulary.get(key + next.key) : undefined;
        const until = joined ? next!.end : end;
        if (engine.some(own => own.start < until && own.end > start)) continue;
        const replacement = joined ?? (eligible(key, vocabulary) ? (matches.get(key) ?? closest(key))[0] : undefined);
        if (replacement) result.push({ start, end: until, original: text.slice(start, until), replacement });
        if (joined) i++;
    }
    return result;
}

export const soapStructured = (text: string) => text.startsWith(SOAP_HEAD);

type Cue = ReturnType<typeof reviewCues>[number];

function moveRanges<T extends { start: number; end: number }>(items: readonly T[], shift: (position: number) => number) {
    return items.map(item => ({ ...item, start: shift(item.start), end: shift(item.end) }));
}

export function soapSections(text: string, suggestions: readonly ReviewSuggestion[], cues: readonly Cue[] = []) {
    const shift = (position: number) => position + SOAP_HEAD.length;
    return { text: SOAP_HEAD + text + SOAP_TAIL, suggestions: moveRanges(suggestions, shift), cues: moveRanges(cues, shift) };
}

export function swapSpeakers(text: string, suggestions: readonly ReviewSuggestion[], cues: readonly Cue[] = []) {
    const shifts: Array<{ at: number; delta: number }> = [];
    let delta = 0;
    const swapped = text.replace(LABEL, (label: string, speaker: string, offset: number) => {
        const next = speaker === 'Medico' ? 'Paziente:' : 'Medico:';
        delta += next.length - label.length;
        shifts.push({ at: offset, delta });
        return next;
    });
    function shift(position: number) {
        let start = 0, end = shifts.length;
        while (start < end) {
            const middle = (start + end) >>> 1;
            if (shifts[middle]!.at < position) start = middle + 1;
            else end = middle;
        }
        return position + (shifts[start - 1]?.delta ?? 0);
    }
    return { text: swapped, suggestions: moveRanges(suggestions, shift), cues: moveRanges(cues, shift) };
}

/** After a free edit, keeps the suggestions outside the changed span, moved by the length difference. */
export function rebaseSuggestions<T extends { start: number; end: number; original: string }>(before: string, after: string, suggestions: readonly T[]): T[] {
    if (!suggestions.length) return [];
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

export function reviewCues(text: string, lines: readonly { text: string; startMs?: number }[]) {
    let from = 0;
    return lines.flatMap(line => {
        const start = text.indexOf(line.text, from);
        if (!line.text || start < 0) return [];
        from = start + line.text.length;
        const seconds = (line.startMs ?? NaN) / 1000;
        if (!Number.isFinite(seconds) || seconds < 0) return [];
        return reviewChecks(line.text).map(part => ({ start: start + part.start, end: start + part.end, original: part.value, seconds }));
    });
}

const DATE = /\d{4}-\d\d-\d\d|\d{1,2}(?:[\/.-]\d{1,2}[\/.-]|°?[ \t]+(?:gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)[ \t]+(?:del[ \t]+)?)\d{4}/u;
const COUNT = /(?:\d+(?:[.,]\d+)?(?:[ \t]*(?:su|\/)[ \t]*\d+)?|zero|uno|due|tre|quattro|cinque|sei|sette|otto|nove|dieci|undici|dodici|tredici|quattordici|quindici|sedici|diciassette|diciotto|diciannove|venti|trenta|quaranta|cinquanta|sessanta|settanta|ottanta|novanta|cento|mille|mezz[oa])/u;
const UNIT = /(?:mcg|[µμu]g|mg|ml|u[.]?i[.]?|mmHg|kg|g|%|(?:mill?i|micro|chilo)?gramm[oi]|millilitr[oi]|unità|gocc[ei]|compress[ae]|capsul[ae]|volt[ae])/u;
const NEGATION = /(?:non|nega(?:no|to|ta)?|senza|nessun[oa]?|mai|sospes[oaie]|interrott[oaie])/u;
const CHECK = new RegExp('(?<![\\p{L}\\d])(?:' + DATE.source + '|' + COUNT.source + '(?:[ \\t]*' + UNIT.source + ')?|'
    + '(?:(?:un|una)[ \\t]+)?' + UNIT.source + '|' + NEGATION.source + ')(?![\\p{L}\\d])', 'giu');

export function reviewChecks(text: string) {
    return [...text.matchAll(CHECK)].map(({ index: start, 0: value }) => ({ start, end: start + value.length, value }));
}

export function adjacentCheck(checks: ReturnType<typeof reviewChecks>, field: Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd'>, forward: boolean) {
    const index = forward ? checks.findIndex(c => c.start >= field.selectionEnd) : checks.findLastIndex(c => c.end <= field.selectionStart);
    return index < 0 ? (forward ? 0 : checks.length - 1) : index;
}
