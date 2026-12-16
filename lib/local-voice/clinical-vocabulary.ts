import words from './clinical-words.json' with { type: 'json' };

export const AMBULATORY_DRUGS: readonly string[] = words.drugs;
export const COMMON_ITALIAN_WORDS: ReadonlySet<string> = new Set(words.common);

export function buildLocalVoiceVocabulary(patientTerms: readonly string[]): string[] {
    const terms = [...patientTerms, ...AMBULATORY_DRUGS].map((term) => term.trim()).filter(Boolean);
    const unique = new Map<string, string>();
    for (const term of terms) if (!unique.has(term.toLowerCase())) unique.set(term.toLowerCase(), term);
    return [...unique.values()];
}

export function recognitionVocabulary(terms: readonly string[]) {
    const units = 'Dose in milligrammi o microgrammi.';
    let used = units.length;
    const names = [];
    for (const name of terms) {
        used += name.length + 2;
        if (used > 600) break;
        names.push(name);
    }
    return [...names, units];
}
